#iam-ory #web-security #kratos

# Third-party cookies and browser privacy changes

> [!abstract] What you will learn
> - What a third-party cookie is, precisely, and why identity systems historically depended on them for silent single sign-on (SSO) in iframes, session checks and front-channel logout.
> - Where each major browser stands at the time of writing: Safari blocks them, Firefox partitions them, Chrome keeps them as a user choice. All of this is version-sensitive.
> - How partitioned cookies (CHIPS), the Storage Access API and Federated Credential Management (FedCM) work, and what each one does and does not replace.
> - What a real Chrome 148 does with an identity provider's cookie inside iframes on different sites, with third-party cookies allowed and blocked.
> - Which Ory flows are affected (Hydra front-channel logout, iframe-based silent authentication) and which are not (anything built from top-level redirects), and why a single-site homelab is largely immune.

## The problem

A **third-party cookie** is a cookie sent in a request whose top-level page belongs to a different site than the cookie's own. When `partner.example.net` embeds an iframe from `idp.example.com`, the iframe's requests carry `idp.example.com`'s cookies, if the browser allows it, even though the address bar shows `partner.example.net`. "Site" means registrable domain plus scheme, as in [[02 - Origins, Sites and the Same-Origin Policy]], so an iframe from `idp.example.com` on `app.example.com` is *not* third-party.

Advertisers used exactly this to follow people across sites: one tracker embedded everywhere, one cookie, one profile. Browsers responded by blocking or partitioning third-party cookies. Identity systems were collateral damage, because several well-known patterns rely on the same mechanism:

| Pattern | What it does | Needs |
|---|---|---|
| Silent authentication in a hidden iframe | The relying party (RP) loads the identity provider's (IdP's) authorization endpoint with `prompt=none` in an invisible iframe to get new tokens without a visible redirect | The IdP's session cookie inside an iframe on the RP's site |
| Session status checks | An IdP iframe polls whether the user is still logged in (the `check_session_iframe` of OpenID Connect (OIDC) Session Management) | The IdP's cookie in an iframe |
| Front-channel logout | At logout, the IdP's page loads each RP's logout URL in hidden iframes so each RP clears its session | Each RP's session cookie in an iframe on the IdP's site |
| Embedded login widgets | A "Sign in with X" button or a login form served from the IdP inside the RP page | The IdP's cookie in an iframe |

All four break when third-party cookies are blocked. Top-level redirects (the authorization code flow, Kratos's browser flows, the redirect bindings of SAML, the Security Assertion Markup Language) do not, because during a top-level visit the IdP is the first party.

## Where browsers stand

> [!question] Verify against current documentation
> Browser cookie policies have changed many times since 2017 and will change again. The statements below were checked against the cited primary sources on 2026-11-29, and the Chrome behaviour was measured in Chrome 148. Re-check before relying on them.

**Safari** has blocked third-party cookies by default since Safari 13.1 and iOS 13.4: "Cookies for cross-site resources are now blocked by default across the board" ([WebKit: Full Third-Party Cookie Blocking and More](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/), 24 March 2020). Third parties that need their cookies must ask through the Storage Access API.

**Firefox** partitions instead of blocking: "From Firefox 103, State Partitioning is turned on by default". A third-party iframe gets a separate cookie jar for each top-level site it is embedded in, so it can keep state on one site but cannot recognise the user across sites ([MDN: State Partitioning](https://developer.mozilla.org/en-US/docs/Web/Privacy/Guides/State_Partitioning), last modified 15 June 2026). Firefox also includes heuristics that grant unpartitioned access automatically "to third parties that receive user interaction", which MDN warns "should not be relied upon for current and future web development".

**Chrome** planned for years to phase out third-party cookies and then reversed course. Google's October 2025 update refers to "announcing that Chrome will maintain our current approach to offering users third-party cookie choice", and announced the phase-out of most other Privacy Sandbox technologies, including Related Website Sets and `requestStorageAccessFor`. It kept CHIPS and FedCM, which "have seen broad adoption, including support from other browsers" ([Privacy Sandbox: Update on Plans for Privacy Sandbox Technologies](https://privacysandbox.com/news/update-on-plans-for-privacy-sandbox-technologies), 17 October 2025). Google's [feature status page](https://privacysandbox.google.com/overview/status) (last updated 20 November 2026) lists CHIPS ("Supported by default in Chrome 114 and higher"), FedCM ("shipped in Chrome 108"), Storage Access ("supported by default from Chrome 119") and storage partitioning under "Continue to support", and Related Website Sets as "Deprecated and removed from Chrome".

So in Chrome third-party cookies work by default, but users can block them, and "by default, third-party cookies are blocked in Incognito mode" ([Chrome Help: Clear, allow and manage cookies in Chrome](https://support.google.com/chrome/answer/95647), read 2026-12-04). For an identity architect the conclusion is the same in every browser: **design as if third-party cookies do not exist**, because for a large share of users they do not.

## The replacements, and what each covers

**Partitioned cookies (CHIPS).** CHIPS stands for Cookies Having Independent Partitioned State. A cookie set with the `Partitioned` attribute (which also requires `Secure`) is stored in a jar keyed by the top-level site as well as the cookie's own site. An embedded widget can keep state on `partner.example.net`, but that state is invisible when the same widget is embedded on `evil.example` or visited directly. That is enough for an embedded chat widget's settings. It is *not* enough for single sign-on, because SSO is precisely about recognising the same user across sites, and a partitioned cookie set under the IdP's own top-level visit is not available in an iframe on the RP.

**The Storage Access API.** An embedded iframe calls `document.hasStorageAccess()` and `document.requestStorageAccess()`. After a user interaction, and subject to browser rules and prompts, the iframe gets its unpartitioned cookies. It suits embedded content the user knowingly interacts with, such as an embedded document editor. It does not suit invisible iframes, which by design have no user interaction.

**Federated Credential Management (FedCM).** FedCM is a browser API for "Sign in with IdP" designed so that it does not need third-party cookies. The RP calls `navigator.credentials.get({identity: …})`; the browser fetches the IdP's configuration and the user's accounts using the IdP's cookies in a special, browser-mediated request; it shows its own account chooser; and only when the user picks an account does the IdP receive a request that ties the user to the RP, and issue a token. The cookie-carrying accounts request is sent "without revealing the RP in the Origin or Referer headers" ([FedCM §3.3](https://w3c-fedid.github.io/FedCM/#idp-api-accounts-endpoint)). The browser, not an iframe, carries the identity across sites. Support differs by browser: Google's status page says FedCM "isn't supported in other browsers yet", so every FedCM integration needs a redirect-based fallback.

**Top-level redirects.** The oldest replacement is also the most robust: send the browser to the IdP and back. Every flow in this book's OAuth, OIDC and Kratos modules works this way, and none of them depends on third-party cookies.

## Seeing it: an IdP cookie in Chrome 148

The program below serves four hosts from one process:

- `idp.example.com`: `/login` sets an `idp_session` cookie (`SameSite=None; Secure; HttpOnly`) in a top-level visit; `/frame` is the page other sites embed. It logs which cookies arrived, sets a partitioned `idp_chips` cookie if it does not have one yet, and reports `document.hasStorageAccess()`. `/top` logs the cookies of a direct, top-level visit.
- `partner.example.net` and `evil.example`: other sites that embed `idp.example.com/frame` in an iframe.
- `app.example.com`: a page on the *same site* as the IdP that embeds it.

`run.sh` drives one Chrome profile through six steps, starting Chrome once per step so that each page load completes on its own. The profile is reused, so cookies persist between steps. It runs the sequence twice: with Chrome's default settings, and with third-party cookies blocked (the "Block third-party cookies" setting, written into the profile's preferences as `cookie_controls_mode: 1`).

`main.go` (Go 1.27.4, standard library only; `http.Cookie` has a `Partitioned` field since Go 1.23):

```go
package main

import (
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
)

var logger = log.New(os.Stdout, "", 0)

const idp = "https://idp.example.com:9409"

func cookies(r *http.Request) string {
	var names []string
	for _, c := range r.Cookies() {
		names = append(names, c.Name)
	}
	if len(names) == 0 {
		return "(none)"
	}
	return strings.Join(names, ",")
}

func embed(w http.ResponseWriter, r *http.Request, site string) {
	w.Header().Set("Content-Type", "text/html")
	fmt.Fprintf(w, `<iframe src="%s/frame?top=%s"></iframe>`, idp, site)
}

func idpHandler(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/login":
		http.SetCookie(w, &http.Cookie{Name: "idp_session", Value: "asha", Path: "/", Secure: true, HttpOnly: true,
			SameSite: http.SameSiteNoneMode, MaxAge: 3600})
		logger.Printf("idp  top-level /login               sets idp_session (SameSite=None)")
	case "/top":
		logger.Printf("idp  top-level navigation           cookies=%s", cookies(r))
	case "/frame":
		top := r.URL.Query().Get("top")
		logger.Printf("idp  iframe on %-19s    cookies=%s", top, cookies(r))
		if _, err := r.Cookie("idp_chips"); err != nil {
			http.SetCookie(w, &http.Cookie{Name: "idp_chips", Value: top, Path: "/", Secure: true,
				SameSite: http.SameSiteNoneMode, Partitioned: true, MaxAge: 3600})
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<script>
document.hasStorageAccess().then(a => fetch("/report?top=%s&has=" + a));
</script>`, url.QueryEscape(top))
	case "/report":
		logger.Printf("idp  iframe on %-19s    document.hasStorageAccess() = %s", r.URL.Query().Get("top"), r.URL.Query().Get("has"))
	}
}

func main() {
	ln, err := net.Listen("tcp", "127.0.0.1:9409")
	if err != nil {
		log.Fatal(err)
	}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.Host)
		switch host {
		case "idp.example.com":
			idpHandler(w, r)
		case "partner.example.net", "evil.example", "app.example.com":
			if r.URL.Path == "/" {
				embed(w, r, host)
			} else {
				http.NotFound(w, r)
			}
		}
	})
	srv := &http.Server{Handler: h, ErrorLog: log.New(io.Discard, "", 0)}
	log.Fatal(srv.ServeTLS(ln, "cert.pem", "key.pem"))
}
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
openssl x509 -in cert.pem -noout -checkend 600 >/dev/null 2>&1 || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=3p demo" \
  -addext "subjectAltName=DNS:idp.example.com,DNS:partner.example.net,DNS:evil.example,DNS:app.example.com" -keyout key.pem -out cert.pem 2>/dev/null
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
P=https://partner.example.net:9409/ E=https://evil.example:9409/ A=https://app.example.com:9409/ I=https://idp.example.com:9409
STEPS=("$I/login" "$P" "$E" "$I/top" "$P" "$A")
LABELS=("Asha logs in at the IdP (top-level)" "partner.example.net embeds the IdP" "evil.example embeds the IdP" \
  "Asha visits the IdP directly (top-level)" "partner.example.net embeds the IdP again" "app.example.com (same site as the IdP) embeds the IdP")
go build -o tpdemo . || exit 1
: > server.log; ./tpdemo >> server.log 2>&1 & SERVER=$!; sleep 1
for mode in default blocked; do
  PROFILE=$(mktemp -d -p "$PWD")
  if [ $mode = blocked ]; then
    mkdir -p "$PROFILE/Default"
    echo '{"profile":{"cookie_controls_mode":1}}' > "$PROFILE/Default/Preferences"
  fi
  echo "== Chrome, third-party cookies: $mode"
  for i in "${!STEPS[@]}"; do
    echo "-- step $((i+1)): ${LABELS[$i]}"
    timeout 15 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
      --host-resolver-rules="MAP idp.example.com 127.0.0.1, MAP partner.example.net 127.0.0.1, MAP evil.example 127.0.0.1, MAP app.example.com 127.0.0.1" \
      --ignore-certificate-errors-spki-list="$SPKI" --virtual-time-budget=5000 --dump-dom "${STEPS[$i]}" >/dev/null 2>&1
    sleep 0.5; cat server.log; : > server.log
  done
  rm -rf "$PROFILE"
done
kill $SERVER; wait $SERVER 2>/dev/null; exit 0
```

Output (Google Chrome 148.0.7778.178, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output):

```text
== Chrome, third-party cookies: default
-- step 1: Asha logs in at the IdP (top-level)
idp  top-level /login               sets idp_session (SameSite=None)
-- step 2: partner.example.net embeds the IdP
idp  iframe on partner.example.net    cookies=idp_session
idp  iframe on partner.example.net    document.hasStorageAccess() = true
-- step 3: evil.example embeds the IdP
idp  iframe on evil.example           cookies=idp_session
idp  iframe on evil.example           document.hasStorageAccess() = true
-- step 4: Asha visits the IdP directly (top-level)
idp  top-level navigation           cookies=idp_session
-- step 5: partner.example.net embeds the IdP again
idp  iframe on partner.example.net    cookies=idp_session,idp_chips
idp  iframe on partner.example.net    document.hasStorageAccess() = true
-- step 6: app.example.com (same site as the IdP) embeds the IdP
idp  iframe on app.example.com        cookies=idp_session
idp  iframe on app.example.com        document.hasStorageAccess() = true
== Chrome, third-party cookies: blocked
-- step 1: Asha logs in at the IdP (top-level)
idp  top-level /login               sets idp_session (SameSite=None)
-- step 2: partner.example.net embeds the IdP
idp  iframe on partner.example.net    cookies=(none)
idp  iframe on partner.example.net    document.hasStorageAccess() = false
-- step 3: evil.example embeds the IdP
idp  iframe on evil.example           cookies=(none)
idp  iframe on evil.example           document.hasStorageAccess() = false
-- step 4: Asha visits the IdP directly (top-level)
idp  top-level navigation           cookies=idp_session
-- step 5: partner.example.net embeds the IdP again
idp  iframe on partner.example.net    cookies=idp_chips
idp  iframe on partner.example.net    document.hasStorageAccess() = false
-- step 6: app.example.com (same site as the IdP) embeds the IdP
idp  iframe on app.example.com        cookies=idp_session
idp  iframe on app.example.com        document.hasStorageAccess() = true
```

### Reading the output

**Default Chrome settings.**
- Steps 2 and 3: the `idp_session` cookie, set during a top-level visit to the IdP, was sent to the IdP's iframe on `partner.example.net` *and* on `evil.example`. This is the classic third-party cookie: silent SSO works, and so does tracking. Any site can embed the IdP and learn whether the visitor is logged in there, which is the kind of cross-site leak WebKit's post calls "login fingerprinting".
- Step 4: a direct visit carried only `idp_session`. The partitioned `idp_chips` cookies set inside the iframes on steps 2 and 3 belong to the `partner.example.net` and `evil.example` partitions, not to the IdP's own top-level partition.
- Step 5: back on `partner.example.net`, the iframe received `idp_session` and the `idp_chips` cookie set there in step 2. On step 3 (`evil.example`) no `idp_chips` arrived, although one had been set on `partner.example.net` a moment earlier: different top-level site, different jar.

**Third-party cookies blocked.**
- Steps 2 and 3: no cookies at all in the iframes, and `document.hasStorageAccess()` returned `false`. Silent SSO in an iframe is dead.
- Step 4: the top-level visit still carried `idp_session`. Redirect-based flows are unaffected.
- Step 5: the iframe on `partner.example.net` received `idp_chips`, the partitioned cookie, but not `idp_session`. Partitioned cookies keep working when third-party cookies are blocked, because they cannot be used to track across sites. They cannot carry the IdP's real session either.

**Step 6 (same site), both modes.** The iframe on `app.example.com` received `idp_session` and had storage access even with third-party cookies blocked. `app.example.com` and `idp.example.com` are one site, so the iframe is not third-party at all. Blocking third-party cookies is about *sites*, not origins.

## What each party trusts

| Party | Before | Now |
|---|---|---|
| The IdP | That its cookie reaches it wherever it is embedded | Only that its cookie reaches it in top-level visits (and same-site embeds); everything else must go through redirects, FedCM or a user-approved storage access grant |
| The RP | That a hidden iframe can refresh tokens and check sessions silently | That it must redirect, use refresh tokens server-side, or use FedCM |
| The browser | Applied cookie rules mechanically | Actively decides which embedded parties may recognise the user across sites, and increasingly mediates sign-in itself (FedCM) |

## How it looks in Ory

**Kratos browser flows** are top-level redirects between your UI and Kratos ([[05 - Sessions, Cookies and Tokens in Kratos]]), so they are not affected, provided the UI and Kratos's public URL share a site. If they are on different sites (UI on `app.example.net`, Kratos on `auth.example.com`), the UI's server-side calls work, but any browser `fetch` from the UI to Kratos with `credentials: "include"` is a third-party request, and the Kratos cookies will not be sent when third-party cookies are blocked. Ory's own documentation states that session cookies across two different top-level domains are supported only on Ory Network or Ory Kratos Enterprise through the Multibrand feature ([[02 - Origins, Sites and the Same-Origin Policy]]); in self-hosted Kratos, keep the UI and Kratos on one registrable domain.

**Hydra** uses top-level redirects for the authorization code flow, so ordinary OAuth and OIDC logins work. Two features do depend on iframes:
- **Front-channel logout.** Hydra's logout page loads every client's `frontchannel_logout_uri` in a hidden iframe (the template in `oauth2/handler.go`, v26.2.0). Each iframe needs that client's own session cookie. For a client on another site than Hydra, the cookie is third-party and is withheld when third-party cookies are blocked: the iframe loads and the client never learns which session to end. Back-channel logout (server-to-server) has no such problem ([[07 - Session Management and Logout in OIDC]], [[08 - Logout in Hydra]]).
- **Silent authentication (`prompt=none`) in an iframe**, implemented by some client libraries for token renewal, needs `ory_hydra_session` inside an iframe on the client's site. Hydra's cookies default to `SameSite=None` ([[03 - Cookies in Depth]]), which permits it, but `SameSite=None` does not override third-party cookie blocking. Use refresh tokens instead ([[05 - Refresh Tokens and Rotation]]).

Hydra v26.2.0 has no `check_session_iframe` (a search of the source found no implementation), so OIDC Session Management's polling iframe is not an option either way.

**FedCM in Kratos.** The open-source Kratos v26.2.0 contains FedCM API definitions (`GET /self-service/fed-cm/parameters`, `POST /self-service/fed-cm/token` in `selfservice/strategy/oidc/fedcm/definitions.go`) and a per-provider `fedcm_config_url` setting whose schema description says it is "only effective in the Ory Network". A running v26.2.0 server answered `GET /self-service/fed-cm/parameters` with 404 on 2026-11-29. Treat FedCM as unavailable in self-hosted Kratos at this version.

> [!question] Verify against current documentation
> Ory may bring FedCM support to the open-source Kratos in a later release. Check the changelog for the version you deploy.

## In the homelab

Every service in the homelab lives under `sanskararora.in`, which is a single site. Step 6 of the demo is the homelab's situation: Kratos at a name such as `auth.sanskararora.in` embedded in, or called from, `grafana.sanskararora.in` is same-site, and its cookies flow even with third-party cookies blocked. That makes the capstone's single-domain design robust against browser privacy changes. Two consequences to remember:

- The robustness comes from sharing one site, which is also why `SameSite` does not separate the public main site from the LAN tools, those reachable only on the home network ([[06 - CSRF]]). It is a trade-off, not a free win.
- If you ever add an RP on another domain (a friend's app, a second domain), plan for redirects only: no iframes, no front-channel logout to that RP, and back-channel logout instead.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Silent token renewal fails in Safari, Firefox or Incognito, works in normal Chrome | `prompt=none` in a hidden iframe; the IdP cookie is third-party there |
| Users stay logged in to some apps after a central logout | Front-channel logout iframes do not receive RP cookies on other sites |
| An embedded login widget always shows "not logged in" | Third-party cookie blocked; use a top-level redirect or a popup |
| A widget's settings persist on one site but not another | Partitioned storage (CHIPS or browser partitioning) working as designed |
| Login works, but the SPA's `fetch` to the auth server never sees the session | The SPA and the auth server are on different sites; the cookie is third-party for those requests |
| Behaviour differs between developers' browsers | Different browsers, settings, or Incognito; reproduce with explicit settings as in the demo |

## Debugging

- **DevTools → Application → Cookies** shows each cookie's partition key (for partitioned cookies) and, in the Network panel (select a request, then its Cookies tab, and enable "show filtered out request cookies"), which cookies were withheld from a request and the reason.
- **Reproduce with blocking on.** Test every identity feature with third-party cookies blocked, in Chrome Incognito, and in Safari or Firefox. The demo's `cookie_controls_mode: 1` preference gives a scriptable Chrome profile with blocking.
- **Ask "is this a top-level visit?"** for every request that needs a session cookie. If not, ask whether the two sites are the same registrable domain.
- **Inside the iframe**, call `document.hasStorageAccess()` and log it, as the demo does.

## When to use what

| Need | Use |
|---|---|
| Sign-in to an RP | Top-level redirect (authorization code flow with PKCE, Proof Key for Code Exchange); FedCM as an enhancement where supported |
| Renew tokens without user interaction | Refresh tokens, held by a backend-for-frontend ([[10 - Tokens vs Sessions]]) |
| Log out of every RP | Back-channel logout, plus short RP session lifetimes |
| State for an embedded widget on each host site | Partitioned cookies (CHIPS) |
| An embedded app the user works in (editor, video) | Storage Access API after user interaction |
| Several apps under one organisation | One registrable domain, which keeps them same-site |

## Key takeaways

- A third-party cookie is one sent in a request whose top-level site differs from the cookie's own site. Same-site subdomains are not third-party.
- Safari blocks third-party cookies by default, Firefox partitions them by default, and Chrome keeps them as a user choice. Design as if they are gone.
- Silent iframe SSO, session check iframes, front-channel logout and embedded login widgets depend on third-party cookies. Top-level redirects do not.
- CHIPS gives an embedded party per-top-level-site state, not cross-site identity. The Storage Access API needs user interaction. FedCM moves federated sign-in into the browser but needs a fallback outside Chromium.
- The demo showed it in Chrome 148: with blocking on, the IdP iframe got nothing on other sites, the top-level visit still worked, partitioned cookies still worked, and the same-site embed was untouched.
- In Ory, Kratos and Hydra's redirect flows are unaffected; Hydra's front-channel logout and iframe-based `prompt=none` are. Self-hosted Kratos v26.2.0 does not serve FedCM.

## Common misconceptions

- **"Chrome kept third-party cookies, so nothing changed."** Safari and Firefox users, Incognito users and Chrome users who block them are a large share of traffic.
- **"`SameSite=None` makes a cookie work in iframes everywhere."** It allows cross-site sending in the cookie rules; third-party cookie blocking applies on top.
- **"Subdomains are third-party."** They are same-site. Blocking is by registrable domain.
- **"Partitioned cookies are a drop-in replacement for SSO cookies."** They are keyed by the top-level site, which is exactly what prevents cross-site recognition.
- **"FedCM replaces OAuth and OIDC."** FedCM is a browser user interface and transport for obtaining a token; the IdP still issues tokens, and you still validate them.

## Self-check questions

1. Define a third-party cookie in terms of sites, and say whether an iframe from `auth.example.com` on `app.example.com` is third-party.
2. In the demo with blocking on, which of `idp_session` and `idp_chips` reached the iframe on step 5, and why?
3. Why does the authorization code flow keep working when third-party cookies are blocked?
4. Why does Hydra's front-channel logout fail for a client on another site, and what replaces it?
5. What does FedCM change about who carries identity across sites?
6. Why is the homelab largely unaffected, and what would change if an RP were added on another domain?

> [!success]- Answers
> 1. It is a cookie sent in a request whose top-level page is on a different site (scheme plus registrable domain) from the cookie's own site. `auth.example.com` in an iframe on `app.example.com` is same-site, so it is not third-party.
> 2. Only `idp_chips`. It is a partitioned cookie set in the `partner.example.net` partition on step 2, and partitioned cookies are allowed even when third-party cookies are blocked. `idp_session` is an unpartitioned cookie in a third-party context, which is what blocking stops.
> 3. Every step is a top-level navigation: the browser visits the authorization server as the first party, so its cookies are first-party during that visit, and the code comes back to the client in another top-level navigation.
> 4. The logout page, on Hydra's site, loads each client's logout URL in an iframe. The client's session cookie is third-party in that iframe and is withheld, so the client cannot identify the session to end. Back-channel logout, a server-to-server call from Hydra to the client, replaces it, together with short client session lifetimes.
> 5. The browser itself fetches the IdP's account information with the IdP's cookies, in a mediated request, shows its own account chooser, and only then lets the IdP issue a token for the RP. No iframe or third-party cookie is needed, and the IdP cannot tie the signed-in user to the RP until the user picks an account.
> 6. All services share the registrable domain `sanskararora.in`, so embedding and cross-subdomain requests are same-site and unaffected (demo step 6). An RP on another domain would be cross-site: it would need redirect-only flows, back-channel logout and no iframe-based features.

## Exercises

1. Add a step to the demo in which the IdP iframe on `partner.example.net` calls `document.requestStorageAccess()` from a click handler, and drive the click with Chrome's `--remote-debugging-port` and a small Python script. Record what happens with blocking on.
2. Change `idp_session` to `SameSite=Lax` and rerun the default mode. Explain the new result on steps 2, 3 and 6.
3. In [[Lab 08 - Hydra Authorization Code with PKCE]], register a client with a `frontchannel_logout_uri` on a different site from Hydra, log in, log out with third-party cookies blocked, and watch the logout iframe's request in DevTools.
4. Write a one-page decision record for the capstone explaining why every relying party must live under `sanskararora.in`, listing the features that would break otherwise.

## What changed in your mental model?

Before: an IdP's cookie is available wherever the IdP is embedded, and `SameSite=None` is the switch that makes cross-site identity work. After: browsers decide which embedded parties may recognise a user across sites, and increasingly the answer is none. Cross-site identity now travels through top-level redirects, through browser-mediated APIs like FedCM, or not at all. Partitioned cookies give embedded parties memory per host site without cross-site identity. And "same site" is a design asset: keeping all your apps under one registrable domain keeps them out of the third-party category entirely.

## Can you explain this to a teammate?

A teammate's single-page app renews tokens with a hidden iframe and `prompt=none`, and it "randomly logs people out on iPhones". Using steps 2 and 4 of the blocked run, explain in two minutes why, and what to replace it with.

## Red-team this design

> A company runs its IdP at `login.example-id.com` and its apps at `app.example.com`, `shop.example.net` and `partner.example.org`. Each app renews tokens with a hidden `prompt=none` iframe every five minutes. Logout uses front-channel iframes only. The login button is an iframe served by the IdP inside each app. A session status iframe polls the IdP every 30 seconds. The team plans to use partitioned cookies "to keep SSO working in Safari".

What can go wrong?

> [!success]- Discussion
> - **Every app is cross-site with the IdP**, so in Safari, Firefox and Chrome with blocking on, the renewal iframe, the login iframe and the status iframe all lose the IdP session. Users see random logouts and broken login buttons.
> - **Front-channel-only logout** fails for every app where the app's cookie is third-party in the IdP's logout page. Sessions survive logout, which is a security problem, not just a usability one. Add back-channel logout and shorter app sessions.
> - **Partitioned cookies do not restore SSO**: a cookie set in the IdP's iframe on `shop.example.net` lives in the `shop.example.net` partition and knows nothing about the user's login at the IdP or on the other apps.
> - **The embedded login iframe** also invites clickjacking and phishing confusion ([[07 - XSS, Clickjacking and CSP]]): users cannot see the IdP's address bar. Use a top-level redirect or a popup.
> - **The fix:** authorization code flow with PKCE via top-level redirects, refresh tokens held server-side for renewal, back-channel logout, FedCM as an optional enhancement in browsers that support it, and, where possible, hosting the IdP on the same registrable domain as the main apps.

## Common interview and system-design question

*"How do browser privacy changes affect single sign-on, and how would you design SSO today?"* A strong answer defines third-party cookies by site, summarises the browser landscape (Safari blocks, Firefox partitions, Chrome offers a choice, all version-sensitive), lists what breaks (silent iframe renewal, session iframes, front-channel logout, embedded login) and what does not (top-level redirect flows). The design: authorization code flow with PKCE via redirects, token renewal with refresh tokens kept server-side, back-channel logout, FedCM as an enhancement with a redirect fallback, CHIPS only for per-site embedded state, and keeping first-party apps on one registrable domain. Strong candidates distinguish `SameSite` from third-party cookie blocking, and site from origin.

## What to build next

Do exercise 4: the decision record is a constraint the capstone depends on. Then read [[10 - Tokens vs Sessions]], which picks up the question this chapter leaves open: if the browser should not hold long-lived tokens and iframes cannot renew them, where should tokens live?

**Next:** [[10 - Tokens vs Sessions]]
