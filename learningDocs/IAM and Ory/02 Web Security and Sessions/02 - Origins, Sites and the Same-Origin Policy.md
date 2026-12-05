#iam-ory #web-security #kratos

# Origins, sites and the same-origin policy

> [!abstract] What you will learn
> - What an origin is, exactly, and how to compare two of them.
> - What a site is, how it is computed from the Public Suffix List, and why `app.example.com` and `auth.example.com` are the same site but different origins.
> - Why `user1.github.io` and `user2.github.io` are different sites, and what `localhost`, IP addresses and ports do to these rules.
> - What the same-origin policy actually blocks (reading), and what it does not block (sending), shown in a real browser with server logs.
> - How pages on different origins can still talk safely (`postMessage`), and the legacy hole (`document.domain`) that browsers are closing.
> - Which later mechanisms are keyed on the origin (CORS, the `Origin` header, `postMessage`) and which on the site (`SameSite` cookies, `Sec-Fetch-Site`).
> - What this means for where Kratos, its UI and your apps can live.

## The problem

Every browser security decision starts with the question "are these two things from the same place?" The answer decides whether a page may read another page's response, whether a cookie is attached to a request, whether a cross-site request forgery (CSRF) defence fires, and whether an iframe may look inside its parent.

The trouble is that the browser has two different definitions of "the same place", and identity systems run straight into the gap between them:

- An **origin** is narrow: scheme, host and port must all match. `https://app.example.com` and `https://auth.example.com` are different origins.
- A **site** is broad: roughly "the same registered domain, over the same scheme". `https://app.example.com` and `https://auth.example.com` are the same site.

Put your app on `app.example.com` and your identity layer on `auth.example.com`, as this book does, and you are cross-origin and same-site at the same time. Cookies (which mostly care about sites) will flow between them, while JavaScript (which cares about origins) will be blocked from reading across them. This chapter makes both definitions precise, shows you a browser applying them, and maps which later mechanism uses which.

## Origin

An origin is defined in [RFC 6454](https://www.rfc-editor.org/rfc/rfc6454) (2011) and, as browsers implement it today, in the [HTML standard §7.1.1](https://html.spec.whatwg.org/multipage/browsers.html#origin). A URL's origin is the tuple **(scheme, host, port)**, with the default port filled in when the URL omits it (80 for `http`, 443 for `https`).

RFC 6454 is blunt about comparison: "Two origins are 'the same' if, and only if, they are identical. In particular: If the two origins are scheme/host/port triples, the two origins are the same if, and only if, they have identical schemes, hosts, and ports" ([§5](https://www.rfc-editor.org/rfc/rfc6454#section-5)). No suffix matching, no wildcards, no "close enough".

| URL A | URL B | Same origin? | Why |
|---|---|---|---|
| `https://app.example.com/dashboard` | `https://app.example.com:443/login` | Yes | Path does not matter; 443 is the default port for `https` |
| `https://app.example.com` | `https://auth.example.com` | No | Different host |
| `https://app.example.com` | `http://app.example.com` | No | Different scheme |
| `https://app.example.com` | `https://app.example.com:8443` | No | Different port |
| `http://localhost:3000` | `http://127.0.0.1:3000` | No | Different host, even though both reach the same socket |

Some URLs have no meaningful origin: `data:` URLs, sandboxed iframes, `file:` URLs in most browsers. They get an **opaque origin**, a unique value that is not the same as any other origin, not even another opaque one created separately. RFC 6454 notes that "a data URI … is not same-origin with itself" ([§5](https://www.rfc-editor.org/rfc/rfc6454#section-5)). When such a document makes a request, the browser sends `Origin: null`. Remember that string: a cross-origin resource sharing (CORS) allow-list that includes `null` admits every sandboxed iframe on the web ([[05 - CORS]]).

## Site

### Registrable domains and the Public Suffix List

To say whether two hosts belong to "the same domain", the browser needs to know where the public part of a name ends and the part someone registered begins. For `example.com` that is easy: `com` is public, and `example.com` is what someone registered. For `bbc.co.uk` or `shop.co.in` it is not: `co.uk` and `co.in` are public, and anyone can register a name directly under them. Nothing in DNS says so.

Browsers use the **Public Suffix List (PSL)**, a community-maintained list of suffixes under which anyone can register names, published at [publicsuffix.org](https://publicsuffix.org/). From it, the URL standard defines a host's **public suffix** (the longest matching entry) and its **registrable domain**: the public suffix plus one more label ([URL standard, host registrable domain](https://url.spec.whatwg.org/#host-registrable-domain)). Informally, people call the registrable domain "eTLD+1" (effective top-level domain plus one label).

The list has two sections:

- The **ICANN section** (ICANN is the body that coordinates top-level domains): real top-level domains and their official second levels (`com`, `in`, `co.in`, `co.uk`).
- The **private section**: suffixes that companies add for their own platforms, so that customers' subdomains are treated as separate sites. `github.io` is there, which is why `user1.github.io` and `user2.github.io` are different sites even though GitHub owns both names.

A host whose public suffix equals the whole host (`com`, or `github.io` itself) has no registrable domain (it is null). IP addresses have none either.

### Same site, schemeful and schemeless

The HTML standard turns registrable domains into sites ([§7.1.1.1](https://html.spec.whatwg.org/multipage/browsers.html#sites)). To obtain the site of an origin: "If origin's host's registrable domain is null, then return (origin's scheme, origin's host). Return (origin's scheme, origin's host's registrable domain)." Two origins are **same site** if their sites have the same scheme and the same host.

So a site is **(scheme, registrable domain)**. The port is ignored, and the scheme counts. The standard also defines an older, weaker comparison, **schemelessly same site**, that ignores the scheme, and its own examples show the difference: `https://example.com` and `http://non-secure.example.com` are schemelessly same site but not same site.

> [!info] Standard versus implementation
> Including the scheme ("schemeful same-site") is a relatively recent change. Older documents, older browser versions and some libraries still treat `http://app.example.com` and `https://app.example.com` as the same site. Chrome 148 applies the schemeful rule to `SameSite` cookies: in [[03 - Cookies in Depth]] a form post from `http://blog.example.com` to `https://app.example.com` is treated as cross-site. If you test other browsers, verify against current documentation.

The URL standard itself warns against leaning on these concepts: "The notion of 'public suffix' and 'registrable domain' cannot be relied-upon to provide a hard security boundary, as the public suffix list will diverge from client to client" ([URL standard, host registrable domain](https://url.spec.whatwg.org/#host-registrable-domain)), and the HTML standard adds that "the same site and schemelessly same site concepts should be avoided when possible, in favor of same origin checks". Browsers ship a copy of the list and update it with releases, so a suffix added last month may not be known to an old browser. Treat "same site" as a coarse grouping for cookies and request labelling. Make security decisions on origins wherever you can.

### Computing it: a small Go tool

The program below computes origins, public suffixes, registrable domains and sites for pairs of URLs, using Go's copy of the PSL in `golang.org/x/net/publicsuffix`, and applies the HTML standard's comparison rules.

`main.go` (Go 1.27.4, `golang.org/x/net` v0.63.0):

```go
package main

import (
	"fmt"
	"net/netip"
	"net/url"
	"strings"

	"golang.org/x/net/publicsuffix"
)

type origin struct{ scheme, host, port string }

func (o origin) String() string { return "(" + o.scheme + ", " + o.host + ", " + o.port + ")" }

func originOf(raw string) origin {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		panic("not an absolute URL: " + raw)
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return origin{strings.ToLower(u.Scheme), host, port}
}

func isIP(host string) bool {
	_, err := netip.ParseAddr(strings.Trim(host, "[]"))
	return err == nil
}

func publicSuffix(host string) string {
	if isIP(host) {
		return "(none: IP address)"
	}
	ps, icann := publicsuffix.PublicSuffix(host)
	switch {
	case icann:
		return ps + " (ICANN)"
	case strings.Contains(ps, "."):
		return ps + " (private)"
	default:
		return ps + " (no rule, *)"
	}
}

func registrableDomain(host string) string {
	if isIP(host) {
		return ""
	}
	rd, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err != nil {
		return ""
	}
	return rd
}

func siteOf(o origin) string {
	if rd := registrableDomain(o.host); rd != "" {
		return o.scheme + "://" + rd
	}
	return o.scheme + "://" + o.host
}

func sameOrigin(a, b origin) bool { return a == b }

func schemelesslySameSite(a, b origin) bool {
	ra, rb := registrableDomain(a.host), registrableDomain(b.host)
	if a.host == b.host && ra == "" {
		return true
	}
	return ra != "" && ra == rb
}

func sameSite(a, b origin) bool { return siteOf(a) == siteOf(b) }

func yn(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

var pairs = [][2]string{
	{"https://app.example.com/dashboard", "https://app.example.com:443/login"},
	{"https://app.example.com", "https://auth.example.com"},
	{"https://app.example.com", "https://app.example.com:8443"},
	{"https://app.example.com", "http://app.example.com"},
	{"https://app.example.com", "https://partner.example.net"},
	{"https://sanskararora.in", "https://airflow.sanskararora.in"},
	{"https://airflow.sanskararora.in", "https://grafana.lab.sanskararora.in"},
	{"https://shop.co.in", "https://bank.co.in"},
	{"https://user1.github.io", "https://user2.github.io"},
	{"https://github.io", "https://user1.github.io"},
	{"http://localhost:3000", "http://127.0.0.1:3000"},
	{"http://127.0.0.1:3000", "http://127.0.0.1:4433"},
	{"http://app.localhost", "http://auth.localhost"},
	{"http://[::1]:4433", "http://[::1]:4455"},
}

func main() {
	fmt.Println("PSL snapshot:", publicsuffix.List)
	fmt.Println()
	seen := map[string]bool{}
	fmt.Printf("%-43s %-24s %-19s %s\n", "ORIGIN (TUPLE)", "PUBLIC SUFFIX", "REGISTRABLE DOMAIN", "SITE")
	for _, p := range pairs {
		for _, raw := range p {
			o := originOf(raw)
			if seen[o.String()] {
				continue
			}
			seen[o.String()] = true
			rd := registrableDomain(o.host)
			if rd == "" {
				rd = "(null)"
			}
			fmt.Printf("%-43s %-24s %-19s %s\n", o, publicSuffix(o.host), rd, siteOf(o))
		}
	}
	fmt.Println()
	fmt.Printf("%-34s %-37s %-7s %-10s %s\n", "A", "B", "SAME-", "SCHEMELESS", "SAME-")
	fmt.Printf("%-34s %-37s %-7s %-10s %s\n", "", "", "ORIGIN", "SAME-SITE", "SITE")
	for _, p := range pairs {
		a, b := originOf(p[0]), originOf(p[1])
		fmt.Printf("%-34s %-37s %-7s %-10s %s\n", p[0], p[1],
			yn(sameOrigin(a, b)), yn(schemelesslySameSite(a, b)), yn(sameSite(a, b)))
	}
}
```

Output of `go run .` (captured 2026-11-29):

```text
PSL snapshot: publicsuffix.org's public_suffix_list.dat, git revision d6c92f1bbb7433e5db7b8405c25d4035fb8ff376 (2026-02-06T07:36:33Z)

ORIGIN (TUPLE)                              PUBLIC SUFFIX            REGISTRABLE DOMAIN  SITE
(https, app.example.com, 443)               com (ICANN)              example.com         https://example.com
(https, auth.example.com, 443)              com (ICANN)              example.com         https://example.com
(https, app.example.com, 8443)              com (ICANN)              example.com         https://example.com
(http, app.example.com, 80)                 com (ICANN)              example.com         http://example.com
(https, partner.example.net, 443)           net (ICANN)              example.net         https://example.net
(https, sanskararora.in, 443)               in (ICANN)               sanskararora.in     https://sanskararora.in
(https, airflow.sanskararora.in, 443)       in (ICANN)               sanskararora.in     https://sanskararora.in
(https, grafana.lab.sanskararora.in, 443)   in (ICANN)               sanskararora.in     https://sanskararora.in
(https, shop.co.in, 443)                    co.in (ICANN)            shop.co.in          https://shop.co.in
(https, bank.co.in, 443)                    co.in (ICANN)            bank.co.in          https://bank.co.in
(https, user1.github.io, 443)               github.io (private)      user1.github.io     https://user1.github.io
(https, user2.github.io, 443)               github.io (private)      user2.github.io     https://user2.github.io
(https, github.io, 443)                     github.io (private)      (null)              https://github.io
(http, localhost, 3000)                     localhost (no rule, *)   (null)              http://localhost
(http, 127.0.0.1, 3000)                     (none: IP address)       (null)              http://127.0.0.1
(http, 127.0.0.1, 4433)                     (none: IP address)       (null)              http://127.0.0.1
(http, app.localhost, 80)                   localhost (no rule, *)   app.localhost       http://app.localhost
(http, auth.localhost, 80)                  localhost (no rule, *)   auth.localhost      http://auth.localhost
(http, [::1], 4433)                         (none: IP address)       (null)              http://[::1]
(http, [::1], 4455)                         (none: IP address)       (null)              http://[::1]

A                                  B                                     SAME-   SCHEMELESS SAME-
                                                                         ORIGIN  SAME-SITE  SITE
https://app.example.com/dashboard  https://app.example.com:443/login     yes     yes        yes
https://app.example.com            https://auth.example.com              no      yes        yes
https://app.example.com            https://app.example.com:8443          no      yes        yes
https://app.example.com            http://app.example.com                no      yes        no
https://app.example.com            https://partner.example.net           no      no         no
https://sanskararora.in            https://airflow.sanskararora.in       no      yes        yes
https://airflow.sanskararora.in    https://grafana.lab.sanskararora.in   no      yes        yes
https://shop.co.in                 https://bank.co.in                    no      no         no
https://user1.github.io            https://user2.github.io               no      no         no
https://github.io                  https://user1.github.io               no      no         no
http://localhost:3000              http://127.0.0.1:3000                 no      no         no
http://127.0.0.1:3000              http://127.0.0.1:4433                 no      yes        yes
http://app.localhost               http://auth.localhost                 no      no         no
http://[::1]:4433                  http://[::1]:4455                     no      yes        yes
```

### Reading the output

- **`app.example.com` and `auth.example.com`** are cross-origin but same-site. This is the book's standard layout, and it is the layout Kratos expects: the browser treats the identity layer and the app as "the same site" for cookies, while JavaScript on one cannot read the other.
- **Every name under `sanskararora.in`** is one site: the public `airflow.sanskararora.in`, the LAN-only `grafana.lab.sanskararora.in` and the apex. In browser terms, a page on any of them is same-site with all the others, which is useful for one login across the homelab and is also why a compromised or careless subdomain affects all of them ([[03 - Cookies in Depth]] shows how).
- **`shop.co.in` and `bank.co.in`** are different sites, because `co.in` is on the ICANN section of the list. Without the PSL, a naive "last two labels" rule would treat every `.co.in` company as one site.
- **`user1.github.io` and `user2.github.io`** are different sites because `github.io` is in the private section. `github.io` itself has a null registrable domain, so its site is just its own host.
- **Ports never matter for sites**: `127.0.0.1:3000` and `127.0.0.1:4433` are same-site, and so are the two IPv6 loopback ports. Two unrelated services on one machine, on different ports, are same-site with each other. Cookies do not isolate by port at all, as Ory's own documentation warns ([[03 - Cookies in Depth]]).
- **`localhost` and `127.0.0.1`** are different sites, so a local setup that mixes the two names breaks cookie-based login in confusing ways. Pick one name and use it everywhere.
- **`app.localhost` and `auth.localhost`** are different sites. `localhost` has no PSL entry, so the list's default rule (`*`, "any unknown top-level label is a public suffix") applies, and each `*.localhost` name becomes its own registrable domain. Do not use `*.localhost` names to simulate the app-plus-auth layout locally; they behave like two unrelated companies. Use real subdomains of one domain, mapped to `127.0.0.1` (the demo below does exactly that).

## The same-origin policy: what it blocks and what it does not

The **same-origin policy (SOP)** is the browser rule that a document from one origin cannot read data belonging to another origin. It is not one specification clause but a family of checks spread across the HTML and Fetch standards. Its central idea is easy to state and easy to misremember:

> The same-origin policy restricts **reading** across origins. It does not, in general, restrict **sending**.

A page on `evil.example` cannot read the response to a request it makes to `api.example.com`, and cannot look inside an `api.example.com` iframe. But it can cause the browser to send requests to `api.example.com`: navigations, form posts, images, scripts, and even `fetch` calls whose responses it then cannot see. The web was built on cross-site links, forms and embedded images long before the SOP existed, and the policy could not break them.

This is the most important fact in browser security for identity engineers, because cookies ride along on many of those requests. CSRF ([[06 - CSRF]]) is nothing more than "Mallory's page makes the browser send a request that carries Asha's cookie". The SOP does not stop it, because nothing needs to be read.

### Seeing it: a real browser against four hostnames

The program below serves four hostnames from one HTTPS server on `127.0.0.1:9401`: `app.example.com`, `auth.example.com`, `api.example.com` (all one site) and `evil.example` (a different site). Chrome is told to resolve all of them to `127.0.0.1`, so the browser sees the book's real example names. Every request is logged with its `Origin`, `Sec-Fetch-Site`, `Sec-Fetch-Mode` and `Content-Type` headers and its body.

- The page on `app.example.com` reads its own `/me`, tries to read `api.example.com/me`, embeds an `auth.example.com` iframe, receives a `postMessage` from it, tries to reach into the iframe's DOM, and then tries the legacy `document.domain` trick.
- The page on `evil.example` tries to read `api.example.com/me`, then sends three `POST` requests to `api.example.com/notes` (a `fetch`, a `no-cors` `fetch` and a plain HTML form), loads an image from it, and embeds and pokes at an `api.example.com` iframe.

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
)

var logger = log.New(os.Stdout, "", 0)

const appPage = `<!doctype html><title>app</title>
<pre id="out"></pre>
<iframe id="f"></iframe>
<script>
document.getElementById("f").src = "https://auth.example.com:9401/frame" + location.search;
const out = (s) => document.getElementById("out").textContent += s + "\n";
const read = (url) => fetch(url).then(r => r.text()).then(t => "read " + t, e => e.name + ": " + e.message);
const frameMsg = new Promise(res => addEventListener("message", e => res(e)));
(async () => {
  out("A1 same-origin fetch /me:          " + await read("/me"));
  out("A2 fetch api.example.com/me:       " + await read("https://api.example.com:9401/me"));
  const e = await frameMsg;
  out("A3 postMessage event.origin:       " + e.origin + " data=" + JSON.stringify(e.data));
  const f = document.getElementById("f");
  out("A4 frame.contentDocument:          " + f.contentDocument);
  try { f.contentWindow.document.title; out("A5 frame DOM: readable"); }
  catch (err) { out("A5 frame.contentWindow.document:  " + err.name); }
  try { document.domain = "example.com"; } catch (err) { out("   document.domain setter threw " + err.name); }
  out("A6 originAgentCluster=" + window.originAgentCluster + " document.domain=" + document.domain);
  try { out("A7 after document.domain: frame title = " + f.contentWindow.document.title); }
  catch (err) { out("A7 after document.domain:         " + err.name); }
})();
</script>`

const framePage = `<!doctype html><title>auth frame</title><script>
try { document.domain = "example.com"; } catch (e) {}
parent.postMessage({from: "auth", originAgentCluster: window.originAgentCluster}, "https://app.example.com:9401");
</script>`

const evilPage = `<!doctype html><title>evil</title>
<pre id="out"></pre>
<iframe name="sink" style="display:none"></iframe>
<form id="csrf" method="post" action="https://api.example.com:9401/notes" target="sink">
<input name="note" value="form post from evil.example"></form>
<script>
const out = (s) => document.getElementById("out").textContent += s + "\n";
const read = (url, opts) => fetch(url, opts).then(r => r.text()).then(t => "read " + t, e => e.name + ": " + e.message);
const api = "https://api.example.com:9401";
const loaded = (el) => new Promise(res => { el.onload = () => res("load"); el.onerror = () => res("error"); });
(async () => {
  out("E1 fetch GET /me:                  " + await read(api + "/me"));
  out("E2 fetch POST /notes (text/plain): " + await read(api + "/notes",
      {method: "POST", headers: {"Content-Type": "text/plain"}, body: "note=fetch from evil.example"}));
  const r = await fetch(api + "/notes", {method: "POST", mode: "no-cors", body: "note=no-cors fetch from evil.example"});
  out("E3 no-cors POST resolved:          type=" + r.type + " status=" + r.status + " body=" + JSON.stringify(await r.text()));
  document.getElementById("csrf").submit();
  await new Promise(res => setTimeout(res, 500));
  out("E4 form POST submitted into hidden iframe");
  const img = new Image(); const p = loaded(img); img.src = api + "/pixel.gif?from=evil";
  out("E5 img request made, image " + await p);
  const f = document.createElement("iframe");
  f.src = api + "/page"; document.body.append(f); await new Promise(res => setTimeout(res, 500));
  out("E6 iframe api.example.com/page:  contentDocument=" + f.contentDocument);
  try { out("E7 frame title: " + f.contentWindow.document.title); }
  catch (err) { out("E7 frame.contentWindow.document:  " + err.name); }
})();
</script>`

func logRequest(r *http.Request, body []byte) {
	line := fmt.Sprintf("[%s] %s %s", strings.TrimSuffix(r.Host, ":9401"), r.Method, r.URL.Path)
	for _, h := range []string{"Origin", "Sec-Fetch-Site", "Sec-Fetch-Mode", "Content-Type"} {
		if v := r.Header.Get(h); v != "" {
			line += fmt.Sprintf(" %s=%s", h, v)
		}
	}
	if len(body) > 0 {
		line += fmt.Sprintf(" body=%q", body)
	}
	logger.Println(line)
}

func handler(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	host, _, _ := strings.Cut(r.Host, ":")
	path := r.URL.Path
	if path == "/favicon.ico" {
		http.NotFound(w, r)
		return
	}
	logRequest(r, body)
	if r.URL.Query().Get("oac") == "0" {
		w.Header().Set("Origin-Agent-Cluster", "?0")
	}
	switch {
	case path == "/me":
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"host":%q,"user":"asha@example.com"}`, host)
	case host == "app.example.com" && path == "/":
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, appPage)
	case host == "auth.example.com" && path == "/frame":
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, framePage)
	case host == "evil.example" && path == "/":
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, evilPage)
	case host == "api.example.com" && path == "/notes" && r.Method == "POST":
		w.Header().Set("Content-Type", "text/plain")
		io.WriteString(w, "note saved")
	case host == "api.example.com" && path == "/page":
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, `<title>api page</title><p>private</p>`)
	case path == "/pixel.gif":
		w.Header().Set("Content-Type", "image/gif")
		w.Write([]byte("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"))
	default:
		http.NotFound(w, r)
	}
}

func main() {
	ln, err := net.Listen("tcp", "127.0.0.1:9401")
	if err != nil {
		log.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(handler), ErrorLog: log.New(io.Discard, "", 0)}
	log.Fatal(srv.ServeTLS(ln, "cert.pem", "key.pem"))
}
```

The demo uses HTTPS so that the pages are secure contexts, as in production. The certificate is a throwaway self-signed one, which `run.sh` generates when it is missing or about to expire. Rather than disabling certificate checks, Chrome is told to accept exactly this one public key through `--ignore-certificate-errors-spki-list` with the key's SHA-256 hash, so every other certificate is still checked normally. `run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
openssl x509 -in cert.pem -noout -checkend 600 >/dev/null 2>&1 || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=sop demo" \
  -addext "subjectAltName=DNS:app.example.com,DNS:auth.example.com,DNS:api.example.com,DNS:evil.example" -keyout key.pem -out cert.pem 2>/dev/null
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
chrome() {
  local profile; profile=$(mktemp -d -p "$PWD")
  google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$profile" \
    --host-resolver-rules="MAP *.example.com 127.0.0.1, MAP evil.example 127.0.0.1" \
    --ignore-certificate-errors-spki-list="$SPKI" \
    --virtual-time-budget=5000 --dump-dom "$1" 2>/dev/null \
    | sed -n '/<pre id="out">/,/<\/pre>/p' | sed 's/<[^>]*>//g; /^$/d'
  rm -rf "$profile"
}
go build -o sop . || exit 1
: > server.log
./sop >> server.log 2>&1 &
SERVER=$!
sleep 1
echo "== Chrome: page on https://app.example.com:9401/"; chrome "https://app.example.com:9401/"
echo; echo "== Server log"; cat server.log; : > server.log
echo; echo "== Chrome: same page, both documents send Origin-Agent-Cluster: ?0"; chrome "https://app.example.com:9401/?oac=0"
echo; echo "== Server log"; cat server.log; : > server.log
echo; echo "== Chrome: page on https://evil.example:9401/"; chrome "https://evil.example:9401/"
echo; echo "== Server log"; cat server.log
kill $SERVER; wait $SERVER 2>/dev/null
```

Output (Google Chrome 148.0.7778.178, Go 1.27.4, captured 2026-11-29):

```text
== Chrome: page on https://app.example.com:9401/
A1 same-origin fetch /me:          read {"host":"app.example.com","user":"asha@example.com"}
A2 fetch api.example.com/me:       TypeError: Failed to fetch
A3 postMessage event.origin:       https://auth.example.com:9401 data={"from":"auth","originAgentCluster":true}
A4 frame.contentDocument:          null
A5 frame.contentWindow.document:  SecurityError
A6 originAgentCluster=true document.domain=app.example.com
A7 after document.domain:         SecurityError

== Server log
[app.example.com] GET / Sec-Fetch-Site=none Sec-Fetch-Mode=navigate
[app.example.com] GET /me Sec-Fetch-Site=same-origin Sec-Fetch-Mode=cors
[auth.example.com] GET /frame Sec-Fetch-Site=same-site Sec-Fetch-Mode=navigate
[api.example.com] GET /me Origin=https://app.example.com:9401 Sec-Fetch-Site=same-site Sec-Fetch-Mode=cors

== Chrome: same page, both documents send Origin-Agent-Cluster: ?0
A1 same-origin fetch /me:          read {"host":"app.example.com","user":"asha@example.com"}
A2 fetch api.example.com/me:       TypeError: Failed to fetch
A3 postMessage event.origin:       https://auth.example.com:9401 data={"from":"auth","originAgentCluster":false}
A4 frame.contentDocument:          null
A5 frame.contentWindow.document:  SecurityError
A6 originAgentCluster=false document.domain=example.com
A7 after document.domain: frame title = auth frame

== Server log
[app.example.com] GET / Sec-Fetch-Site=none Sec-Fetch-Mode=navigate
[auth.example.com] GET /frame Sec-Fetch-Site=same-site Sec-Fetch-Mode=navigate
[app.example.com] GET /me Sec-Fetch-Site=same-origin Sec-Fetch-Mode=cors
[api.example.com] GET /me Origin=https://app.example.com:9401 Sec-Fetch-Site=same-site Sec-Fetch-Mode=cors

== Chrome: page on https://evil.example:9401/
E1 fetch GET /me:                  TypeError: Failed to fetch
E2 fetch POST /notes (text/plain): TypeError: Failed to fetch
E3 no-cors POST resolved:          type=opaque status=0 body=""
E4 form POST submitted into hidden iframe
E5 img request made, image load
E6 iframe api.example.com/page:  contentDocument=null
E7 frame.contentWindow.document:  SecurityError

== Server log
[evil.example] GET / Sec-Fetch-Site=none Sec-Fetch-Mode=navigate
[api.example.com] GET /me Origin=https://evil.example:9401 Sec-Fetch-Site=cross-site Sec-Fetch-Mode=cors
[api.example.com] POST /notes Origin=https://evil.example:9401 Sec-Fetch-Site=cross-site Sec-Fetch-Mode=cors Content-Type=text/plain body="note=fetch from evil.example"
[api.example.com] POST /notes Origin=https://evil.example:9401 Sec-Fetch-Site=cross-site Sec-Fetch-Mode=no-cors Content-Type=text/plain;charset=UTF-8 body="note=no-cors fetch from evil.example"
[api.example.com] POST /notes Origin=https://evil.example:9401 Sec-Fetch-Site=cross-site Sec-Fetch-Mode=navigate Content-Type=application/x-www-form-urlencoded body="note=form+post+from+evil.example"
[api.example.com] GET /pixel.gif Sec-Fetch-Site=cross-site Sec-Fetch-Mode=no-cors
[api.example.com] GET /page Sec-Fetch-Site=cross-site Sec-Fetch-Mode=navigate
```

### Reading the output

**Same site does not mean same origin (A1, A2).** The app page read its own `/me`. Its `fetch` to `api.example.com/me` failed with `TypeError: Failed to fetch`, even though `api.example.com` is the same site. The server log shows that the request still arrived, with `Origin: https://app.example.com:9401` and `Sec-Fetch-Site: same-site`. The browser sent it, received the response, and refused to hand it to the page, because the response did not grant access with CORS headers. Allowing that read is exactly what CORS is for ([[05 - CORS]]).

**Frames are walled off by origin (A4, A5).** `contentDocument` is `null` and touching `contentWindow.document` throws `SecurityError` for the `auth.example.com` iframe, although it is the same site.

**`postMessage` is the sanctioned channel (A3).** The iframe sent a message with an explicit target origin, and the parent received it with `event.origin` set by the browser to `https://auth.example.com:9401`. That value cannot be forged by the sender, which makes it the thing to check. The HTML standard says: "Authors should check the origin attribute to ensure that messages are only accepted from domains that they expect to receive messages from", and "Authors should not use the wildcard keyword (*) in the targetOrigin argument in messages that contain any confidential information" ([HTML, web messaging security](https://html.spec.whatwg.org/multipage/web-messaging.html#authors)). Identity widgets, embedded login and OpenID Connect (OIDC) session iframes all communicate this way, and a missing origin check is a classic token-theft bug.

**`document.domain`, the legacy hole (A6, A7).** Historically, two pages on `app.example.com` and `auth.example.com` could both set `document.domain = "example.com"` and then script each other freely, discarding the port and host parts of the origin check. In the first run, Chrome 148 silently ignored the setter (`document.domain` stayed `app.example.com`) and `originAgentCluster` was `true`: documents are isolated by origin by default. In the second run, both documents sent the response header `Origin-Agent-Cluster: ?0`, opting out of that isolation. Then the setter worked, and the app page read the auth frame's title. The HTML standard says to "avoid using the document.domain setter" and that the feature "is in the process of being removed from the web platform". If you find `Origin-Agent-Cluster: ?0` or `document.domain` in a codebase, treat it as a finding.

> [!question] Verify against current documentation
> The default isolation of documents by origin (`originAgentCluster` true unless a page opts out) is what Chrome 148 did here. Other browsers and versions may differ, and the opt-out may be removed entirely in the future.

**The evil page could read nothing (E1, E2, E6, E7).** Every read failed, or every frame access threw.

**But every request arrived (server log).** This is the lesson of the chapter. From a different site, `api.example.com` received:

- a `fetch` `POST` with `Content-Type: text/plain`, **body included**, even though the page then got `TypeError`. A `text/plain` `POST` is a CORS "simple request" that is sent without asking permission first (a preflight); only the response is withheld.
- a `no-cors` `POST`, which resolved for the page as an opaque response: `type=opaque status=0 body=""`. The page learns nothing, but the server did the work.
- a plain HTML form `POST`, `application/x-www-form-urlencoded`, exactly as if the user had submitted it.
- an image request and an iframe navigation.

Had `api.example.com` used cookie sessions, and had the browser attached the cookie to those requests, each would have been an authenticated action that Mallory's page triggered and the SOP did nothing to stop. Whether the cookie is attached depends on its `SameSite` attribute ([[03 - Cookies in Depth]]), and the defences are in [[06 - CSRF]].

**The browser told the server where each request came from.** Look at the headers it added:

- `Origin` was sent on every cross-origin `fetch` and on the cross-site form post, but not on the same-origin `GET /me`, the image, or the navigations. Its absence on simple `GET`s is normal, so a server cannot require it everywhere.
- `Sec-Fetch-Site` was `none` for typed-in navigations, `same-origin`, `same-site` (from `app.example.com` to `api.example.com` or `auth.example.com`) and `cross-site` (from `evil.example`). These are the Fetch Metadata request headers, and they use the site definition from this chapter. A server can reject `cross-site` requests to sensitive endpoints with one check, which is one of the CSRF defences in [[06 - CSRF]].

## Which mechanisms use origins and which use sites

| Mechanism | Keyed on | Consequence |
|---|---|---|
| Same-origin policy for reading responses and frame DOMs | Origin | `app.example.com` cannot read `auth.example.com`'s responses without CORS |
| CORS (`Access-Control-Allow-Origin`) | Origin | Allow-lists name exact origins ([[05 - CORS]]) |
| The `Origin` request header | Origin | What a CSRF origin check compares against |
| `postMessage` (`event.origin`, `targetOrigin`) | Origin | Check exact origins on both ends |
| Web storage (`localStorage`, `sessionStorage`), IndexedDB | Origin (and, when embedded under another top-level site, partitioned by that site in modern browsers) | Tokens in `localStorage` on `app.example.com` are invisible to `auth.example.com` scripts, and visible to every script on `app.example.com` ([[07 - XSS, Clickjacking and CSP]], [[09 - Third-Party Cookies and Browser Privacy Changes]]) |
| Cookie scope (`Domain`, host-only) | Host and domain, not origin | Cookies ignore ports, and by default ignore the scheme too. A `Domain=example.com` cookie reaches every subdomain ([[03 - Cookies in Depth]]) |
| `SameSite` cookie attribute | Site | A request from `blog.example.com` to `app.example.com` is same-site, so `SameSite=Strict` cookies are sent with it |
| `Sec-Fetch-Site` | Site (with `same-origin` as a special case) | `same-site` means "another origin under the same registrable domain", which is not necessarily trustworthy |
| Third-party cookie blocking, storage partitioning | Site (top-level site) | Decides whether an embedded `auth.example.com` iframe on `partner.example.net` sees its cookies ([[09 - Third-Party Cookies and Browser Privacy Changes]]) |

The pattern: anything that reads data is keyed on the origin. Cookies and the defences built around them are keyed on the site, or on the domain. Every subdomain of a registrable domain is therefore inside your cookie and `SameSite` trust boundary, whether you trust it or not.

## What each party trusts

| Party | Trusts | Should not trust |
|---|---|---|
| The browser | Its own origin and site computations, its built-in copy of the PSL | Nothing a page claims about itself; it sets `Origin`, `Sec-Fetch-*` and `event.origin` itself |
| The server | `Origin` and `Sec-Fetch-Site` sent by modern browsers, as hints about where a request came from | That a request came from its own pages just because it carries the right cookie; that `same-site` means "one of ours and safe"; any of these headers from non-browser clients, which can send anything |
| A page receiving `postMessage` | `event.origin`, set by the browser | The message content, until the origin has been checked against an exact allow-list |
| An identity provider on `auth.example.com` | That every subdomain of `example.com` is same-site with it | That every subdomain of `example.com` is as well defended as it is |

## How it looks in Ory

- **Kratos, its UI and your apps should share one registrable domain.** Kratos's browser flows depend on cookies (the session cookie and an anti-CSRF cookie), so the self-service UI, the Kratos public API and the apps that read the session must be same-site, typically `auth.example.com` (Kratos and its UI, possibly behind one proxy) plus `app.example.com`. Ory's documentation states that running session cookies on "two separate top level domains (for example `my-domain.com` and `another-domain.com`) is supported only on Ory Network or Ory Kratos Enterprise through the Multibrand feature" ([Ory docs, Advanced cookie settings](https://www.ory.com/docs/kratos/guides/multi-domain-cookies), read 2026-11-29). That feature is not in the open-source release this book uses.
- **Cookies ignore ports.** The same page warns that "HTTP Cookies ignore ports", and that subdomains can set cookies for parent domains. Kratos running on `127.0.0.1:4433` and another app on `127.0.0.1:3000` share cookies.
- **Cookie domain settings.** `cookies.domain` (anti-CSRF and session cookies) and `session.cookie.domain` (overrides it for the session cookie) decide how widely Kratos's cookies are shared across subdomains. By default they are host-only. [[03 - Cookies in Depth]] explains the trade-off, and [[05 - Sessions, Cookies and Tokens in Kratos]] covers the full configuration.
- **Redirect allow-lists use origins and paths, not sites.** After login, Kratos redirects only to URLs listed in `selfservice.allowed_return_urls`: "List of URLs that are allowed to be redirected to. A redirection request is made by appending `?return_to=...` to Login, Registration, and other self-service flows" (`embedx/config.schema.json`, v26.2.0). Being same-site does not make a return URL acceptable. [[08 - Open Redirects, Fixation, Hijacking and Replay]] reads the matching code.
- **Hydra** is usually on its own subdomain of the same site (`auth.example.com` or `oauth.example.com`), and talks to clients by redirects, which are not subject to the SOP at all. Clients on other sites, for example `partner.example.net`, are normal for OAuth: redirects and back-channel calls cross sites by design.

## In the homelab

Every hostname under `sanskararora.in` is one site: the public `sanskararora.in` and `airflow.sanskararora.in`, the LAN-only `*.lab.sanskararora.in` tools, and any future `auth.sanskararora.in`. That is convenient for the capstone, since one Kratos session cookie can be shared across all of them. It also means every one of those hosts is inside the same `SameSite` boundary. A page on the public main site is "same-site" with Grafana on the LAN, so `SameSite` alone will not stop a request from one to the other, and `Sec-Fetch-Site: same-site` from the public site says nothing about trust. `metrics.sunny` is a different site altogether: a cookie set for `sanskararora.in` will never reach it. [[02 - Capstone Architecture Options and Trust Boundaries]] uses these facts to choose hostnames.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `TypeError: Failed to fetch` from a same-site API | Same site is not same origin; the API needs CORS headers for that exact origin |
| Login works on `localhost` but not `127.0.0.1`, or the reverse | Different sites; cookies set under one name are never sent to the other |
| A local setup with `app.localhost` and `auth.localhost` loses the session or the CSRF cookie | `*.localhost` names are separate sites; use subdomains of one domain mapped to `127.0.0.1` |
| A CSRF-protected endpoint still executes requests from an attacker's page | The SOP does not block sending; the endpoint lacks a token, `Origin` or `Sec-Fetch-Site` check, or the cookie is `SameSite=None` |
| An embedded widget's messages are accepted from any page | `message` handler does not check `event.origin` |
| Tokens posted to the wrong window | `postMessage(data, "*")` |
| An old site breaks in a new browser because two subdomains can no longer script each other | It relied on `document.domain`, which modern browsers neutralise by default |
| A cookie from one GitHub Pages site is rejected for another, or a cookie for `co.in` is ignored | PSL: browsers refuse cookies scoped to a public suffix |

## Debugging

- **Compute both relationships before anything else.** For the two URLs involved, write down the origin tuples and the sites. Use the Go tool above, or reason from the PSL ([publicsuffix.org/list](https://publicsuffix.org/list/)).
- **Read the browser's own verdict.** In DevTools, the Network tab shows the `Sec-Fetch-Site` request header on every request: `same-origin`, `same-site`, `cross-site` or `none`. That is the browser's computation, including its copy of the PSL.
- **Separate "not sent" from "not readable".** If the console shows a CORS error, check the server log: the request almost certainly arrived. A missing request points at something else (mixed content, a blocked scheme, a service worker).
- **For frames and messaging**, log `event.origin` in the `message` handler and compare it with the exact allow-list. In the console, `window.originAgentCluster` tells you whether `document.domain` can have any effect.
- **For local development**, use one consistent hostname scheme. Map real-looking subdomains to `127.0.0.1` with `/etc/hosts` or Chrome's `--host-resolver-rules`, as the demo does.

## When to use which boundary

| Decision | Use |
|---|---|
| Which origins may read your API's responses | Exact origins (CORS allow-list) |
| Which origins may send you `postMessage`s, and to which window you send secrets | Exact origins |
| Whether a state-changing request is acceptable | Origin check or `Sec-Fetch-Site: same-origin`, plus a CSRF token or `SameSite` cookie ([[06 - CSRF]]) |
| Where to put the identity layer relative to apps | Same registrable domain (`auth.example.com` next to `app.example.com`) for cookie-based sessions; different sites only through redirect-based protocols such as OIDC |
| Hosting untrusted or user-generated content | A different registrable domain (the way GitHub uses `github.io`), never a subdomain of your main one |

## Key takeaways

- An origin is (scheme, host, port) and two origins are the same only if all three match exactly. A site is (scheme, registrable domain), with ports ignored.
- The registrable domain comes from the Public Suffix List, which is why `shop.co.in` and `bank.co.in`, or `user1.github.io` and `user2.github.io`, are different sites. The list differs between browsers and versions, so it is not a hard security boundary.
- `app.example.com` and `auth.example.com` are same-site and cross-origin: cookies and `SameSite` treat them as one site, while the same-origin policy keeps their scripts and responses apart.
- The same-origin policy blocks reading across origins, not sending. Forms, images, navigations and even `fetch` requests reach other sites, with their bodies, which is the root of CSRF.
- Use `postMessage` with an exact `targetOrigin` and an exact `event.origin` check for cross-origin communication. Treat `document.domain` and `Origin-Agent-Cluster: ?0` as findings.
- Reading is keyed on origins; cookies, `SameSite` and `Sec-Fetch-Site` are keyed on sites. Every subdomain of your registrable domain is inside your cookie trust boundary.
- Kratos and its UI must share a registrable domain with the apps that use its session cookie; sharing across unrelated domains is an Ory Network/Enterprise feature.

## Common misconceptions

- **"Same site means same origin."** `app.example.com` and `api.example.com` are the same site and different origins. The demo's `fetch` between them failed.
- **"The same-origin policy stops other sites from calling my API."** It stops them from reading the response. The request, with its body and possibly its cookies, still arrives.
- **"A CORS error means the request was blocked."** For simple requests the server has already processed it. Only the response was withheld from the page.
- **"Ports isolate services on the same host."** For origins, yes. For sites and cookies, no.
- **"Subdomains are separate security domains."** For scripts, yes. For cookies and `SameSite`, every subdomain of the registrable domain is the same site.
- **"`localhost` subdomains are a good local stand-in for `app.` and `auth.` subdomains."** Each `*.localhost` name is its own site.

## Self-check questions

1. Are `https://auth.example.com` and `https://auth.example.com:4433` the same origin? The same site?
2. Why are `user1.github.io` and `user2.github.io` different sites, while `airflow.sanskararora.in` and `grafana.lab.sanskararora.in` are the same site?
3. In the demo, the evil page's `fetch` `POST` to `/notes` failed with `TypeError`. What did the server receive, and why does that matter for a cookie-authenticated API?
4. A page receives login results from an embedded iframe through `postMessage`. Which two checks must the code perform, one on each side?
5. Why does the URL standard say that registrable domains cannot be a hard security boundary?
6. You run Kratos at `http://127.0.0.1:4433` and its UI at `http://localhost:3000`. The UI never sees the session. Why?

> [!success]- Answers
> 1. Not the same origin: the ports differ (443 versus 4433). The same site: ports are ignored, and both have scheme `https` and registrable domain `example.com`.
> 2. `github.io` is on the private section of the Public Suffix List, so each `*.github.io` name is its own registrable domain. `sanskararora.in` is not a public suffix (`in` is), so every name under it shares the registrable domain `sanskararora.in`.
> 3. It received the full `POST` with its `text/plain` body (`note=fetch from evil.example`). The browser withheld only the response. If the API authenticated by cookie and the cookie was attached, the action would have been performed as the logged-in user. That is CSRF.
> 4. The sender passes an exact target origin rather than `"*"`, so the message is only delivered if the receiving window is on that origin. The receiver checks `event.origin` against an exact allow-list before using the data.
> 5. Because the list is copied into each browser and updated at different times, different clients can disagree about where a registrable domain ends. Decisions that need to be reliable should use exact origins.
> 6. `127.0.0.1` and `localhost` are different hosts and different sites, so cookies set by Kratos on `127.0.0.1` are never sent to, or readable by, `localhost`. Use one hostname for both, or same-site subdomains of one domain.

## Exercises

1. Add five pairs to the Go tool that you think are surprising, for example a `*.vercel.app`, `*.pages.dev` or `*.blogspot.com` host, an internationalised domain, and a host with a trailing dot. Predict each result first, then check whether each suffix is in the ICANN or private section of the list.
2. Extend the demo's evil page with a `fetch` `POST` that sets `Content-Type: application/json`. Predict what the server log shows, run it, and explain the difference from the `text/plain` request. You will meet the explanation, the CORS preflight, in [[05 - CORS]].
3. Change the auth frame in the demo to send its message with `targetOrigin` `"*"`, and add a second iframe from `evil.example` that also posts to the parent. Write a `message` handler that accepts only the auth frame's messages, and show it ignoring the evil one.
4. For your homelab, list every hostname under `sanskararora.in` (public and LAN) and every other name you use (`metrics.sunny`, IPs). Group them into sites. Which group will the capstone's session cookie cover, and which tools fall outside it?

## What changed in your mental model?

Before: "same domain" is one idea, and the same-origin policy stops other sites from talking to my API. After: there are two boundaries. The origin (scheme, host, port) governs who may read, and it is strict. The site (scheme, registrable domain from the Public Suffix List) governs cookies and request labelling, and it is broad enough to include every subdomain. The same-origin policy never stopped other sites from sending requests, with bodies, to my API. It only hides the response from them.

## Can you explain this to a teammate?

Your teammate asks why their React app on `app.example.com` gets a CORS error calling `api.example.com` ("it's the same domain!") while a CSRF test from `evil.example` manages to create records. Explain both behaviours in two minutes using the words *origin*, *site*, *same-origin policy* and *simple request*, and point to the server log lines in the demo that prove it.

## Red-team this design

> A company runs its customer app at `app.example.com` and its identity server at `auth.example.com`. To avoid CORS, the auth server's login widget is embedded as an iframe and sends the user's access token to the parent with `parent.postMessage(token, "*")`. The parent page accepts any message whose data looks like a JWT. Both pages set `document.domain = "example.com"` and send `Origin-Agent-Cluster: ?0` so that the app can read the widget's form state. Customers can publish their own pages at `<customer>.example.com`. The API trusts any request whose `Sec-Fetch-Site` is `same-site`.

What can go wrong?

> [!success]- Discussion
> - **`postMessage(token, "*")`:** if anything can navigate the parent window, or if the widget is framed by a different page, the token goes to whoever the parent is. Use an exact target origin.
> - **No origin check on the receiver:** any page that can get a reference to the app's window, such as a pop-up it opened or an iframe it hosts, can post a fake "JWT" and log the user into an attacker's account, or inject data. Check `event.origin` exactly.
> - **`document.domain` with `Origin-Agent-Cluster: ?0`:** every page on any `*.example.com` host that does the same can script the auth widget. That includes customer pages, which are attacker-controlled.
> - **Customer content on subdomains:** `<customer>.example.com` is same-site with the app and the identity server, so `SameSite` cookies flow from it, cookies scoped to `example.com` reach it, and it can toss cookies onto the parent domain. User content belongs on a separate registrable domain, ideally one on the Public Suffix List, as GitHub does with `github.io`.
> - **Trusting `Sec-Fetch-Site: same-site`:** customer pages are same-site. Accept only `same-origin` (plus explicitly allow-listed origins via an `Origin` check) for sensitive endpoints, and remember that non-browser clients can send any header they like.

## Common interview and system-design question

*"Explain the same-origin policy, and how it relates to CORS and CSRF."* A strong answer defines an origin precisely (scheme, host, port, exact match) and says the SOP restricts reading responses and frame contents across origins, not sending requests. CORS is an opt-in, server-controlled relaxation of the reading restriction, so it can only ever make things more permissive. CSRF exists because sending was never restricted and browsers attach cookies to cross-site requests. Strong candidates also distinguish origin from site (registrable domain via the Public Suffix List), explain why `SameSite` cookies use the site, and point out that subdomains of one domain are same-site, so a compromised subdomain weakens `SameSite`-based defences.

## What to build next

Keep both programs. [[03 - Cookies in Depth]] uses a similar multi-hostname server with cookies and logs which ones each request carries, and [[05 - CORS]] makes an API grant one exact origin read access and then breaks that configuration on purpose.

**Next:** [[03 - Cookies in Depth]]
