#iam-ory #web-security

Every identity protocol in this book runs over HTTP, through a browser it does not control, carried by redirects, cookies and tokens. This module covers that ground: how HTTP and TLS behave where identity is concerned, what an origin and a site are, every cookie attribute, how sessions are built and attacked, CORS, CSRF, XSS and CSP, the attacks that keep recurring in login flows, the changing rules around third-party cookies, and then tokens: when to use them instead of sessions, how a JWT is built, signed and validated, the three kinds of OAuth token, and API keys.

> [!tip] Time
> About 12 hours of reading and 6 hours of hands-on work. You need Go, Python, curl, openssl, Google Chrome (several demos drive it headless) and the Kratos and Hydra v26.2.0 binaries built by `demos/build-ory.sh`. The labs linked from this module need no containers and no Kubernetes.

## Reading order

1. [[01 - HTTP for Identity Engineers]]
2. [[02 - Origins, Sites and the Same-Origin Policy]]
3. [[03 - Cookies in Depth]]
4. [[04 - Sessions in Depth]]
5. [[05 - CORS]]
6. [[06 - CSRF]]
7. [[07 - XSS, Clickjacking and CSP]]
8. [[08 - Open Redirects, Fixation, Hijacking and Replay]]
9. [[09 - Third-Party Cookies and Browser Privacy Changes]]
10. [[10 - Tokens vs Sessions]]
11. [[11 - JWT Anatomy]]
12. [[12 - JWT Algorithms, Keys and JWKS]]
13. [[13 - JWT Validation and Attacks]]
14. [[14 - Access, ID and Refresh Tokens]]
15. [[15 - API Keys and Service Credentials]]

Chapters 1 to 9 are about browsers and are best read in order. Chapters 11 to 14 (tokens) build on chapter 10 and on chapter 8 of Module 01, and can be read without chapters 1 to 9. Chapter 10 links the two halves.

Labs for this module: [[Lab 01 - Sessions and Cookies from Scratch]] after chapter 4, [[Lab 02 - Break and Fix CSRF]] after chapter 6, and [[Lab 03 - Naive JWT Validation and How It Fails]] after chapter 13.

## You are ready to move on when…

- Given two URLs, you can say whether they are same-origin and whether they are same-site.
- You can explain why a login form's response must be a 303 (or 302) redirect and never a 307.
- You can pick every attribute for a session cookie and justify each one.
- You can explain why CORS does not stop CSRF.
- You can list the JWT validation steps from memory and name the attack each step prevents.
- You can argue for or against storing tokens in `localStorage` for a given app.

## Module wrap-up

### What changed in your mental model?

Before: the browser is a neutral pipe, a login sets "a cookie", and a JWT is a secure session. After: the browser is an active participant with its own rules about which origin may read what, when cookies are attached, how redirects rewrite requests, and what the `Referer` header leaks. Sessions and tokens are two different answers to "how does the next request prove who it is", each with a different failure profile. A JWT is only as trustworthy as the validation code that reads it.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, why `app.example.com` can be attacked through a bug on `blog.example.com` even though they are different origins, and which cookie settings limit the damage. Use the words *origin*, *site*, *registrable domain*, `SameSite`, `Domain` and `__Host-` correctly.

### Red-team this design

> A single-page app on `app.example.com` logs users in through `auth.example.com`. After login, the auth server redirects with `307` to `https://app.example.com/#token=<JWT>`. The SPA stores the JWT in `localStorage` and sends it as a bearer token to `api.example.com`, which accepts any JWT whose signature verifies with any key listed in the JWT's `jku` header. The API enables CORS with `Access-Control-Allow-Origin` reflecting the request's `Origin` and `Access-Control-Allow-Credentials: true`. Tokens last 30 days. The marketing team runs a WordPress blog on `blog.example.com`.

Find at least six problems, say which chapter of this module covers each, and rank them by impact.

### Common interview and system-design question

*"Should our new web app use cookie sessions or JWTs?"* A strong answer refuses the false choice. For a browser app served by your own backend, it chooses a server-side session in an `HttpOnly`, `Secure`, `SameSite` cookie with the `__Host-` prefix, plus CSRF defences. It chooses short-lived access tokens for APIs called by other services, mobile apps or CLIs. It explains revocation, logout, XSS exposure and token leakage for each, and mentions the backend-for-frontend pattern for single-page apps that call APIs.

### What to build next

Do [[Lab 01 - Sessions and Cookies from Scratch]], [[Lab 02 - Break and Fix CSRF]] and [[Lab 03 - Naive JWT Validation and How It Fails]] if you have not yet. Then audit one app in your homelab with browser DevTools: list every cookie it sets with all attributes, every redirect in its login flow with status codes, and its security headers. Keep the notes for [[01 - Capstone Requirements and Inventory]].

Runnable code for this module: `demos/02-web-security/` (see `demos/README.md`).

**Next:** [[01 - What SSO Really Means]] (Module 03, Protocols).
