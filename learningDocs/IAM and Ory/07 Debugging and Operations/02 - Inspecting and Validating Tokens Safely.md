#iam-ory #ops #hydra

# Inspecting and validating tokens safely

> [!abstract] What you will learn
> - Why pasting a production token into a website, a chat, a ticket or a command line is a credential leak, with the standards that say so, and what to share instead (a fingerprint).
> - The difference between decoding a token (anyone can), validating it (only with the issuer's keys and the right expectations) and introspecting it (only the issuer can), and which question each one answers.
> - The ordered list of checks a resource server must make on a JSON Web Token (JWT) access token, with the specification behind each one.
> - A local inspection tool that explains every check, run against real Ory Hydra v26.2.0 tokens: a valid access token, an issuer with a trailing slash, an ID token presented to an API, a tampered token, an `alg: none` forgery, an expired token and an opaque token before and after revocation.
> - What Hydra's tokens look like from the outside: opaque `ory_at_` tokens, JWT access tokens with `typ: JWT`, separate signing keys per token kind, and an introspection endpoint that must never be exposed.
> - How to choose between a shell one-liner, a validation library, introspection and the issuer's logs when a token is rejected.

## The problem

At 2 a.m. the reports API rejects every request from the mobile app with `401 invalid_token`. Someone copies an access token out of the app's debug log and pastes it into the first JWT decoder website a search engine offers. The claims look fine. The team concludes the API is broken and spends an hour on the wrong component.

Two things went wrong.

1. **The token was leaked.** An access token is a bearer credential: whoever holds it can use it ([[10 - Tokens vs Sessions]], [[14 - Access, ID and Refresh Tokens]]). It was in a debug log, then on a website the team does not control, then probably in the incident chat.
2. **Decoding is not validating.** The website showed what the token *claims*. It did not check whether the API should *accept* it: whether the signature verifies with the issuer's current key, whether the issuer string matches exactly, whether the audience is this API, whether the clock agrees. The failing check was one of those.

This chapter is the safe, local way to answer "why is this token rejected?". It builds on [[11 - JWT Anatomy]] and [[13 - JWT Validation and Attacks]], which cover the format and the attacks in depth, and focuses on the operational habit: inspect locally, validate the way the recipient does, ask the issuer when the token is opaque, and never let the token itself travel.

## Why a pasted token is a leaked token

The OAuth bearer token specification puts it first among its recommendations: "Client implementations MUST ensure that bearer tokens are not leaked to unintended parties, as they will be able to use them to gain access to protected resources. This is the primary security consideration when using bearer tokens and underlies all the more specific recommendations that follow" ([RFC 6750 §5.3](https://www.rfc-editor.org/rfc/rfc6750#section-5.3)). A website you paste a token into is an unintended party. So is a chat channel, a ticket, a screenshot and a log file.

"The decoder runs in the browser, nothing is uploaded" does not change that:

- **You cannot verify it.** You would have to read the page's JavaScript every time you load it, because it can change on any deploy. Browser extensions with access to the page also see what you paste.
- **The token is still live.** Until `exp`, or until it is revoked, anyone who obtains it acts as Asha. A refresh token can mint new access tokens for weeks.
- **The claims are personal data.** A JWT's payload is readable by anyone. RFC 9068, the JWT access token profile, notes that "it now becomes possible for clients and potentially even end users to directly peek inside the token claims collection of unencrypted tokens" ([RFC 9068 §6](https://www.rfc-editor.org/rfc/rfc9068#section-6)).
- **It is the counterfeit-resource-server problem in a new form.** The OAuth security best current practice describes attackers who trick a client into "sending access tokens to it that are valid for other resource servers" and then use them ([RFC 9700 §4.9.1](https://www.rfc-editor.org/rfc/rfc9700#section-4.9.1)). A debugging website is a server you send a token to voluntarily.

The same reasoning covers your own tools:

- **Command-line arguments** are visible to other users of the machine in the process list and are saved in shell history. Hydra's own command line takes the token as an argument (`hydra introspect token the-token`, from `hydra introspect token --help` at v26.2.0). Prefer a tool that reads standard input, or a file readable only by you that you delete afterwards.
- **Logs.** The OWASP Logging Cheat Sheet lists data that "should usually not be recorded directly in the logs": among them "Session identification values (consider replacing with a hashed value if needed to track session specific events)", "Access tokens" and "Authentication passwords" ([OWASP Logging Cheat Sheet, Data to exclude](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude), read 2026-11-29).

**Share a fingerprint instead.** A truncated SHA-256 hash of the token, such as `sha256:000da7ef5994642d`, identifies it in a ticket, a log line or a chat without being usable. Anyone holding the token can compute the same fingerprint and confirm "yes, that one", and nobody can turn the fingerprint back into the token.

> [!danger] Production-critical
> If a production token was pasted somewhere it should not be, treat it as compromised: revoke it at the issuer (and the refresh token and session behind it), then look for its use in access logs. A short `exp` limits the damage only for access tokens. Refresh tokens and session tokens stay usable until they are revoked.

## Decode, validate, introspect

Three different operations answer three different questions:

| Operation | Needs | Answers | Cannot answer |
|---|---|---|---|
| **Decode** | Nothing: the header and payload are only base64url-encoded | What does the token *claim*? | Is it genuine? Is it for me? Is it still live? |
| **Validate** (locally) | The issuer's public keys and the recipient's expectations: issuer, audience, algorithms, clock | Would *this recipient* accept it, and if not, which check fails? | Was it revoked? (unless you also check a revocation list) |
| **Introspect** | Access to the issuer's introspection endpoint | Is it active *right now*, according to the issuer? Works for opaque tokens. | Nothing about the token's format; you trust the issuer's answer |

```mermaid
flowchart TD
    T["A token you were given"] --> P{"Three dot-separated parts?"}
    P -->|"no"| O["Opaque token<br/>only the issuer knows what it means"]
    O --> I["Introspect at the issuer (RFC 7662)<br/>active, sub, scope, exp"]
    P -->|"yes"| D["Decode header and payload locally<br/>never on a website"]
    D --> K["What kind? access token, ID token, logout token, something else"]
    K --> V["Validate as the intended recipient would<br/>alg allow list, key from the issuer, signature, iss, aud, exp, nbf, typ"]
    V -->|"a check fails"| F["That check is your bug<br/>configuration on one side or the other"]
    V -->|"all pass, still rejected"| R["Ask the issuer: revoked? Look at the recipient's own logs and policy"]
```

## The checks, in order

A resource server receiving a JWT access token must make these checks. The order matters for debugging: a token that fails an early check gives you no reliable information about the later ones.

| # | Check | Why, and the source |
|---|---|---|
| 1 | **`alg` is on a fixed allow list** for this issuer | The algorithm comes from the attacker-controlled header. "Libraries MUST enable the caller to specify a supported set of algorithms and MUST NOT use any other algorithms when performing cryptographic operations" ([RFC 8725 §3.1](https://www.rfc-editor.org/rfc/rfc8725#section-3.1)). RFC 9068 adds: "The resource server MUST reject any JWT in which the value of 'alg' is 'none'" ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4)). |
| 2 | **The key comes from the issuer you trust**, chosen by `kid` among *its* published keys | "the application MUST validate that the cryptographic keys used for the cryptographic operations in the JWT belong to the issuer" ([RFC 8725 §3.8](https://www.rfc-editor.org/rfc/rfc8725#section-3.8)). Never follow a `jku` or `x5u` URL from the header, which "could result in server-side request forgery (SSRF) attacks" ([RFC 8725 §3.10](https://www.rfc-editor.org/rfc/rfc8725#section-3.10)). |
| 3 | **The signature verifies** | Otherwise nothing else in the token means anything. |
| 4 | **`iss` matches exactly** | "The issuer identifier for the authorization server … MUST exactly match the value of the 'iss' claim" ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4)). Exactly means string comparison: a trailing slash is a different issuer. |
| 5 | **`aud` contains this resource server** | "if the audience value is not present or not associated with the recipient, it MUST reject the JWT" ([RFC 8725 §3.9](https://www.rfc-editor.org/rfc/rfc8725#section-3.9)). This is what stops a token for one API being replayed at another, and what stops an ID token, whose `aud` is the client ID ([OpenID Connect Core §3.1.3.7](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation)), being used as an access token. |
| 6 | **`exp` is in the future, `nbf` in the past**, with small leeway | "Implementers MAY provide for some small leeway, usually no more than a few minutes, to account for clock skew" ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4)). |
| 7 | **`typ` is the expected type** where the issuer sets one | Explicit typing prevents "one kind of JWT [being] confused for another" ([RFC 8725 §3.11](https://www.rfc-editor.org/rfc/rfc8725#section-3.11)). RFC 9068 requires `at+jwt` and says resource servers "reject tokens carrying any other value" (§4). Hydra does not set it; see "How it looks in Ory". |
| 8 | **`sub` and scopes make sense for this request** | "the application MUST validate that the subject value corresponds to a valid subject and/or issuer-subject pair at the application" ([RFC 8725 §3.8](https://www.rfc-editor.org/rfc/rfc8725#section-3.8)). Then authorization: does `scp` allow this operation ([[10 - Calling APIs with Access Tokens]])? |

Use a maintained library for checks 1 to 7 and configure it explicitly: pass the algorithm list, the issuer and the audience. Libraries differ in what they check by default. The demo uses PyJWT 2.15.1. It refuses to decode at all unless the caller names the allowed algorithms ("It is required that you pass in a value for the "algorithms" argument"), it checks `iss` only when given an expected issuer, and it rejects a token that carries an `aud` claim when no expected audience is configured (`InvalidAudienceError`), all confirmed by running it.

## Local tools

| Tool | Use it for | Watch out for |
|---|---|---|
| A shell one-liner (`cut -d. -f2`, base64url-decode) | A quick look at the claims of a JWT | It proves nothing about authenticity. Typing the token on the command line puts it in shell history. |
| `tokcheck.py` (this chapter) | Explaining *which* check fails, against the issuer's real keys | A teaching tool: its algorithm list and checks are fixed. Use your resource server's library and configuration for the final word. |
| The library your resource server uses (PyJWT, `jwcrypto`, `go-jose`, `golang-jwt`) in a scratch program | Reproducing exactly what production does | Copy production's configuration, not the library's defaults. |
| Introspection (`POST` to the issuer's RFC 7662 endpoint) | Opaque tokens; "was this revoked?" | Needs credentials or network access to the issuer. Hydra's endpoint is on the unauthenticated admin port. |
| The issuer's logs and admin API | Why the token was issued the way it was | Logs may contain the very tokens you are protecting ([[06 - Reading Ory Logs and Errors]]). |

## Seeing it: real Hydra tokens, checked locally

The demo starts Hydra v26.2.0 and obtains real tokens:

- an **authorization code flow with PKCE** (Proof Key for Code Exchange) for client `app`, whose tokens are JWTs (`access_token_strategy: jwt` on the client) with audience `https://api.example.com`. `curl` plays the browser; the login and consent decisions go straight to Hydra's admin API, so no UI is needed;
- a **client credentials** token for client `batch`, also a JWT, with a two-second lifetime;
- an **opaque** client credentials token for client `legacy`.

It then runs `tokcheck.py` as the API at `api.example.com` would, in seven scenarios. Tokens live in a temporary directory readable only by the user and are deleted on exit.

`hydra.yml`:

```yaml
dsn: memory
serve:
  public: {host: 127.0.0.1, port: 22520}
  admin: {host: 127.0.0.1, port: 22521}
urls:
  self: {issuer: http://127.0.0.1:22520}
  login: http://127.0.0.1:22529/login
  consent: http://127.0.0.1:22529/consent
log:
  level: warn
  format: json
secrets:
  system: ["token-inspection-demo-system-secret"]
```

`tokcheck.py` (Python 3.13, PyJWT 2.15.1 with `cryptography` 50.0.2, as pinned in `requirements.txt`). It reads the token from standard input only, prints a fingerprint, decodes the header and claims, explains each check, and then lets PyJWT make the real decision with the same expectations:

```python
#!/usr/bin/env python3
"""Inspect and validate a token locally, explaining every check. The token is read from stdin, never from argv.

Signature and claim validation is done by PyJWT; this script only adds the explanations around it.
"""
import argparse
import base64
import datetime
import hashlib
import json
import sys
import urllib.parse
import urllib.request

import jwt

ALLOWED_ALGS = ["RS256", "ES256", "EdDSA"]
PREFIXES = {"ory_at_": "Ory Hydra access token", "ory_rt_": "Ory Hydra refresh token",
            "ory_ac_": "Ory Hydra authorization code", "ory_st_": "Ory Kratos session token"}


def b64json(part):
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def when(ts, now):
    t = datetime.datetime.fromtimestamp(ts, datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    d = int(ts - now)
    rel = f"in {d}s" if d >= 0 else f"{-d}s ago"
    return f"{t} ({rel})"


def get_json(url, data=None):
    req = urllib.request.Request(url, data=urllib.parse.urlencode(data).encode() if data else None,
                                 headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.load(r)


def kind_of(claims):
    if {"nonce", "at_hash", "auth_time"} & claims.keys() and not {"scp", "scope", "client_id"} & claims.keys():
        return "ID token (has nonce/at_hash/auth_time, no scope or client_id)"
    if {"scp", "scope", "client_id"} & claims.keys():
        return "access token (has scope or client_id)"
    return "unknown"


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--issuer", help="the exact iss value this resource server expects")
    ap.add_argument("--audience", help="the aud value this resource server expects")
    ap.add_argument("--jwks", help="JWKS URL; default: jwks_uri from the issuer's discovery document")
    ap.add_argument("--leeway", type=int, default=30, help="allowed clock skew in seconds")
    ap.add_argument("--introspect", help="RFC 7662 introspection URL, used for opaque tokens")
    ap.add_argument("--quiet-claims", action="store_true", help="do not print the claims")
    a = ap.parse_args()
    if sys.stdin.isatty():
        sys.exit("paste the token on stdin (it is never accepted as an argument, which would land in shell history)")
    token = sys.stdin.read().strip()
    now = datetime.datetime.now(datetime.UTC).timestamp()
    print(f"fingerprint: sha256:{hashlib.sha256(token.encode()).hexdigest()[:16]}  (safe to quote in tickets and logs)")
    parts = token.split(".")
    if len(parts) != 3:
        print(f"format: not a JWS (has {len(parts)} dot-separated parts, {len(token)} characters): an opaque token.")
        print("        Its meaning is known only to the issuer; no local tool can validate it.")
        for prefix, what in PREFIXES.items():
            if token.startswith(prefix):
                print(f"prefix: {prefix} = {what}")
        if a.introspect:
            r = get_json(a.introspect, {"token": token})
            keep = {k: r[k] for k in ("active", "client_id", "sub", "scope", "aud", "exp", "token_type") if k in r}
            if "exp" in keep:
                keep["exp"] = when(keep["exp"], now)
            print("introspection: " + json.dumps(keep))
        return
    header, claims = b64json(parts[0]), b64json(parts[1])
    sig = base64.urlsafe_b64decode(parts[2] + "=" * (-len(parts[2]) % 4))
    print(f"format: JWS compact serialization, {len(token)} characters")
    print("header: " + json.dumps(header))
    if not a.quiet_claims:
        print("claims:")
        for k, v in claims.items():
            shown = when(v, now) if k in ("exp", "iat", "nbf", "auth_time", "rat") and isinstance(v, (int, float)) else json.dumps(v)
            print(f"  {k:<10} {shown}")
    print(f"signature: {len(sig)} bytes, not shown")
    print(f"looks like: {kind_of(claims)}")

    results = []

    def check(ok, msg):
        results.append(ok)
        print(("  PASS " if ok else "  FAIL ") + msg)

    print("checks:")
    alg = header.get("alg")
    check(alg in ALLOWED_ALGS, f"alg {alg!r} is {'on' if alg in ALLOWED_ALGS else 'NOT on'} the allow list {ALLOWED_ALGS}")
    key = None
    if alg in ALLOWED_ALGS:
        if not a.jwks and not a.issuer:
            print("  WARN no --issuer or --jwks: discovering keys from the token's own iss, which a real validator must never do")
        base = (a.issuer or claims.get("iss", "")).rstrip("/")
        jwks_url = a.jwks or get_json(base + "/.well-known/openid-configuration")["jwks_uri"]
        try:
            key = jwt.PyJWKClient(jwks_url, cache_jwk_set=False).get_signing_key_from_jwt(token)
            check(True, f"kid {header.get('kid', '')[:8]}... found in {jwks_url}")
        except jwt.PyJWKClientError as e:
            check(False, f"no key for kid {header.get('kid')!r} in {jwks_url}: {e}")
    if key:
        try:
            jwt.decode(token, key, algorithms=[alg], options={"verify_aud": False, "verify_iss": False,
                                                              "verify_exp": False, "verify_nbf": False, "verify_iat": False})
            check(True, "signature verifies with that key")
        except jwt.InvalidSignatureError:
            check(False, "signature does NOT verify: the token was altered or signed by someone else")
    if a.issuer:
        check(claims.get("iss") == a.issuer, f"iss {claims.get('iss')!r} {'==' if claims.get('iss') == a.issuer else '!='} expected {a.issuer!r} (exact string match)")
    if a.audience:
        aud = claims.get("aud")
        auds = aud if isinstance(aud, list) else [aud]
        check(a.audience in auds, f"aud {json.dumps(aud)} {'contains' if a.audience in auds else 'does NOT contain'} {a.audience!r}")
    if "exp" in claims:
        check(claims["exp"] + a.leeway > now, f"exp {when(claims['exp'], now)}, leeway {a.leeway}s")
    else:
        check(False, "no exp claim")
    if "nbf" in claims:
        check(claims["nbf"] - a.leeway <= now, f"nbf {when(claims['nbf'], now)}")
    typ = header.get("typ")
    print(f"  INFO typ {typ!r}: RFC 9068 JWT access tokens use 'at+jwt', which lets a resource server refuse ID tokens by type")

    if key:
        try:
            jwt.decode(token, key, algorithms=ALLOWED_ALGS, issuer=a.issuer, audience=a.audience, leeway=a.leeway,
                       options={"require": ["exp", "iss"] + (["aud"] if a.audience else []),
                                "verify_aud": bool(a.audience)})
            lib = "accepted"
        except jwt.PyJWTError as e:
            lib = f"{type(e).__name__}: {e}"
    else:
        try:
            jwt.decode(token, "no-key", algorithms=ALLOWED_ALGS)
            lib = "accepted"
        except jwt.PyJWTError as e:
            lib = f"{type(e).__name__}: {e}"
    failures = results.count(False)
    print(f"PyJWT {jwt.__version__} verdict: {lib}")
    print(f"verdict: {'ACCEPT' if failures == 0 else f'REJECT ({failures} failed)'}")


if __name__ == "__main__":
    main()
```

> [!warning] Toy code
> `tokcheck.py` is a debugging aid. Its algorithm list is fixed, it fetches keys on every run without caching, and without `--issuer` it falls back to discovering keys from the token's own `iss`, which it flags with a warning because a real validator must never do it. Production resource servers configure their validation library once, with the issuer's JWKS URL pinned and keys cached ([[03 - Discovery, JWKS and Key Rotation]]).

`run.sh` (set `PYTHON` to an interpreter with `requirements.txt` installed, for example from `pip install -r requirements.txt` in a virtual environment):

```bash
#!/usr/bin/env bash
# Gets real tokens from Hydra, then inspects and validates them locally with tokcheck.py.
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
PY=${PYTHON:-python3}
$PY -c 'import jwt' 2>/dev/null || { echo "needs PyJWT with cryptography: pip install -r requirements.txt, or set PYTHON"; exit 1; }
PUB=http://127.0.0.1:22520 ADM=http://127.0.0.1:22521 CB=http://127.0.0.1:22529/cb
WORK=$(mktemp -d -p .); chmod 700 "$WORK"
$BIN/hydra serve all --dev --sqa-opt-out -c hydra.yml > "$WORK/hydra.log" 2>&1 &
HPID=$!
trap 'kill $HPID 2>/dev/null; wait $HPID 2>/dev/null; rm -rf "$WORK"' EXIT
for i in $(seq 1 100); do curl -sf $ADM/health/ready > /dev/null && break; sleep 0.2; done
echo "hydra $($BIN/hydra version | awk '/^Version/{print $2}'), $($PY -c 'import sys,jwt,cryptography; print("Python", sys.version.split()[0], "PyJWT", jwt.__version__, "cryptography", cryptography.__version__)')"
j() { $PY -c "import sys,json; print(json.load(sys.stdin)$1)"; }
q() { $PY -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)[sys.argv[2]][0])' "$1" "$2"; }

APP=$(curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_name":"app",
  "grant_types":["authorization_code","refresh_token"],"response_types":["code"],"scope":"openid reports.read",
  "redirect_uris":["'$CB'"],"audience":["https://api.example.com"],"access_token_strategy":"jwt"}')
APP_ID=$(echo "$APP" | j '["client_id"]'); APP_SECRET=$(echo "$APP" | j '["client_secret"]')
SVC=$(curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_name":"batch",
  "grant_types":["client_credentials"],"scope":"reports.read","audience":["https://api.example.com"],
  "access_token_strategy":"jwt","client_credentials_grant_access_token_lifespan":"2s"}')
OPQ=$(curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_name":"legacy",
  "grant_types":["client_credentials"],"scope":"reports.read","access_token_strategy":"opaque"}')

# Authorization code flow with PKCE; curl is the browser, the login and consent decisions go straight to the admin API.
VER=$($PY -c 'import secrets; print(secrets.token_urlsafe(32))')
CH=$(printf %s "$VER" | openssl dgst -sha256 -binary | basenc --base64url | tr -d '=')
JAR=$WORK/jar
LOC=$(curl -s -o /dev/null -w '%{redirect_url}' -c $JAR -b $JAR "$PUB/oauth2/auth?response_type=code&client_id=$APP_ID&redirect_uri=$CB&scope=openid+reports.read&state=s-0123456789&nonce=n-0123456789&audience=https://api.example.com&code_challenge=$CH&code_challenge_method=S256")
LOC=$(curl -s -X PUT -H "Content-Type: application/json" "$ADM/admin/oauth2/auth/requests/login/accept?login_challenge=$(q "$LOC" login_challenge)" -d '{"subject":"asha"}' | j '["redirect_to"]')
LOC=$(curl -s -o /dev/null -w '%{redirect_url}' -c $JAR -b $JAR "$LOC")
LOC=$(curl -s -X PUT -H "Content-Type: application/json" "$ADM/admin/oauth2/auth/requests/consent/accept?consent_challenge=$(q "$LOC" consent_challenge)" \
  -d '{"grant_scope":["openid","reports.read"],"grant_access_token_audience":["https://api.example.com"]}' | j '["redirect_to"]')
LOC=$(curl -s -o /dev/null -w '%{redirect_url}' -c $JAR -b $JAR "$LOC")
curl -s -u "$APP_ID:$APP_SECRET" $PUB/oauth2/token -d grant_type=authorization_code -d "code=$(q "$LOC" code)" \
  -d "redirect_uri=$CB" -d "code_verifier=$VER" > $WORK/tokens.json
j '["access_token"]' < $WORK/tokens.json > $WORK/at
j '["id_token"]' < $WORK/tokens.json > $WORK/idt
curl -s -u "$(echo "$SVC" | j '["client_id"]'):$(echo "$SVC" | j '["client_secret"]')" $PUB/oauth2/token \
  -d grant_type=client_credentials -d scope=reports.read -d audience=https://api.example.com | j '["access_token"]' > $WORK/short
OPQ_AUTH="$(echo "$OPQ" | j '["client_id"]'):$(echo "$OPQ" | j '["client_secret"]')"
curl -s -u "$OPQ_AUTH" $PUB/oauth2/token -d grant_type=client_credentials -d scope=reports.read | j '["access_token"]' > $WORK/opaque

API=(--issuer $PUB --audience https://api.example.com)
echo; echo "== 0. What anyone holding the access token can read, with no key at all"
cut -d. -f2 $WORK/at | tr '_-' '/+' | $PY -c 'import sys,base64; s=sys.stdin.read().strip(); print(base64.b64decode(s+"="*(-len(s)%4)).decode())'
echo; echo "== 1. The JWT access token, checked as api.example.com should"
$PY tokcheck.py "${API[@]}" < $WORK/at
echo; echo "== 2. Same token, resource server configured with a trailing slash on the issuer"
$PY tokcheck.py --issuer $PUB/ --audience https://api.example.com --quiet-claims < $WORK/at | sed -n '/^checks/,$p'
echo; echo "== 3. The ID token presented to the API as if it were an access token"
$PY tokcheck.py "${API[@]}" < $WORK/idt | grep -v '^  \(acr\|amr\|at_hash\|auth_time\|rat\|sid\|jti\|iat\) '
echo; echo "== 4. The access token with one claim edited (sub asha -> ravi), signature kept"
$PY - $WORK/at > $WORK/tampered <<'PYEOF'
import sys, base64, json
h, p, s = open(sys.argv[1]).read().strip().split(".")
c = json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))
c["sub"] = "ravi"
print(h + "." + base64.urlsafe_b64encode(json.dumps(c, separators=(",", ":")).encode()).rstrip(b"=").decode() + "." + s)
PYEOF
$PY tokcheck.py "${API[@]}" --quiet-claims < $WORK/tampered | sed -n '/^checks/,$p'
echo; echo "== 5. A forged token with alg none"
$PY - $WORK/at > $WORK/none <<'PYEOF'
import sys, base64
h, p, s = open(sys.argv[1]).read().strip().split(".")
print(base64.urlsafe_b64encode(b'{"alg":"none","typ":"JWT"}').rstrip(b"=").decode() + "." + p + ".")
PYEOF
$PY tokcheck.py "${API[@]}" --quiet-claims < $WORK/none | sed -n '/^checks/,$p'
echo; echo "== 6. A client_credentials token with a 2 s lifetime, checked 3 s later with no leeway"
sleep 3
$PY tokcheck.py "${API[@]}" --leeway 0 --quiet-claims < $WORK/short | sed -n '/^checks/,$p'
echo; echo "== 7. An opaque token: nothing to decode, ask the issuer (introspection on Hydra's admin port)"
$PY tokcheck.py --introspect $ADM/admin/oauth2/introspect < $WORK/opaque
curl -s -u "$OPQ_AUTH" $PUB/oauth2/revoke -d "token=$(cat $WORK/opaque)" -o /dev/null -w 'revoked at the issuer: HTTP %{http_code}\n'
$PY tokcheck.py --introspect $ADM/admin/oauth2/introspect < $WORK/opaque | grep introspection
```

Output (Ory Hydra v26.2.0 built from the tag with SQLite support, Python 3.13.5, PyJWT 2.15.1, cryptography 50.0.2, captured 2026-11-29). A second run produced the same output apart from the random values: client IDs, `jti`, key IDs, fingerprints and timestamps. Relative times can differ by a second between runs; Hydra rounds `exp` to the nearest second while `iat` is truncated, so `exp - iat` is 3600 or 3601 seconds (`SetExpiresAt(… .Round(time.Second))` in `fosite/handler/oauth2/flow_authorize_code_token.go`).

```text
hydra v26.2.0, Python 3.13.5 PyJWT 2.15.1 cryptography 50.0.2

== 0. What anyone holding the access token can read, with no key at all
{"aud":["https://api.example.com"],"client_id":"b05ed7a0-f939-4e7a-9312-a4894c916b82","exp":1795951118,"ext":{},"iat":1795947517,"iss":"http://127.0.0.1:22520","jti":"8a82c24c-480a-4ee2-a818-0734d3fc1749","nbf":1795947517,"scp":["openid","reports.read"],"sub":"asha"}

== 1. The JWT access token, checked as api.example.com should
fingerprint: sha256:000da7ef5994642d  (safe to quote in tickets and logs)
format: JWS compact serialization, 1137 characters
header: {"alg": "RS256", "kid": "1106aaaa-37d4-4570-afb7-654efbf33109", "typ": "JWT"}
claims:
  aud        ["https://api.example.com"]
  client_id  "b05ed7a0-f939-4e7a-9312-a4894c916b82"
  exp        2026-11-29T11:18:38Z (in 3600s)
  ext        {}
  iat        2026-11-29T10:18:37Z (in 0s)
  iss        "http://127.0.0.1:22520"
  jti        "8a82c24c-480a-4ee2-a818-0734d3fc1749"
  nbf        2026-11-29T10:18:37Z (in 0s)
  scp        ["openid", "reports.read"]
  sub        "asha"
signature: 512 bytes, not shown
looks like: access token (has scope or client_id)
checks:
  PASS alg 'RS256' is on the allow list ['RS256', 'ES256', 'EdDSA']
  PASS kid 1106aaaa... found in http://127.0.0.1:22520/.well-known/jwks.json
  PASS signature verifies with that key
  PASS iss 'http://127.0.0.1:22520' == expected 'http://127.0.0.1:22520' (exact string match)
  PASS aud ["https://api.example.com"] contains 'https://api.example.com'
  PASS exp 2026-11-29T11:18:38Z (in 3600s), leeway 30s
  PASS nbf 2026-11-29T10:18:37Z (in 0s)
  INFO typ 'JWT': RFC 9068 JWT access tokens use 'at+jwt', which lets a resource server refuse ID tokens by type
PyJWT 2.15.1 verdict: accepted
verdict: ACCEPT

== 2. Same token, resource server configured with a trailing slash on the issuer
checks:
  PASS alg 'RS256' is on the allow list ['RS256', 'ES256', 'EdDSA']
  PASS kid 1106aaaa... found in http://127.0.0.1:22520/.well-known/jwks.json
  PASS signature verifies with that key
  FAIL iss 'http://127.0.0.1:22520' != expected 'http://127.0.0.1:22520/' (exact string match)
  PASS aud ["https://api.example.com"] contains 'https://api.example.com'
  PASS exp 2026-11-29T11:18:38Z (in 3599s), leeway 30s
  PASS nbf 2026-11-29T10:18:37Z (1s ago)
  INFO typ 'JWT': RFC 9068 JWT access tokens use 'at+jwt', which lets a resource server refuse ID tokens by type
PyJWT 2.15.1 verdict: InvalidIssuerError: Invalid issuer
verdict: REJECT (1 failed)

== 3. The ID token presented to the API as if it were an access token
fingerprint: sha256:bd814fff62f06965  (safe to quote in tickets and logs)
format: JWS compact serialization, 1200 characters
header: {"alg": "RS256", "kid": "dc632e7d-69d0-4360-bd85-234513ca2c03", "typ": "JWT"}
claims:
  aud        ["b05ed7a0-f939-4e7a-9312-a4894c916b82"]
  exp        2026-11-29T11:18:37Z (in 3598s)
  iss        "http://127.0.0.1:22520"
  nonce      "n-0123456789"
  sub        "asha"
signature: 512 bytes, not shown
looks like: ID token (has nonce/at_hash/auth_time, no scope or client_id)
checks:
  PASS alg 'RS256' is on the allow list ['RS256', 'ES256', 'EdDSA']
  PASS kid dc632e7d... found in http://127.0.0.1:22520/.well-known/jwks.json
  PASS signature verifies with that key
  PASS iss 'http://127.0.0.1:22520' == expected 'http://127.0.0.1:22520' (exact string match)
  FAIL aud ["b05ed7a0-f939-4e7a-9312-a4894c916b82"] does NOT contain 'https://api.example.com'
  PASS exp 2026-11-29T11:18:37Z (in 3598s), leeway 30s
  INFO typ 'JWT': RFC 9068 JWT access tokens use 'at+jwt', which lets a resource server refuse ID tokens by type
PyJWT 2.15.1 verdict: InvalidAudienceError: Audience doesn't match
verdict: REJECT (1 failed)

== 4. The access token with one claim edited (sub asha -> ravi), signature kept
checks:
  PASS alg 'RS256' is on the allow list ['RS256', 'ES256', 'EdDSA']
  PASS kid 1106aaaa... found in http://127.0.0.1:22520/.well-known/jwks.json
  FAIL signature does NOT verify: the token was altered or signed by someone else
  PASS iss 'http://127.0.0.1:22520' == expected 'http://127.0.0.1:22520' (exact string match)
  PASS aud ["https://api.example.com"] contains 'https://api.example.com'
  PASS exp 2026-11-29T11:18:38Z (in 3599s), leeway 30s
  PASS nbf 2026-11-29T10:18:37Z (1s ago)
  INFO typ 'JWT': RFC 9068 JWT access tokens use 'at+jwt', which lets a resource server refuse ID tokens by type
PyJWT 2.15.1 verdict: InvalidSignatureError: Signature verification failed
verdict: REJECT (1 failed)

== 5. A forged token with alg none
checks:
  FAIL alg 'none' is NOT on the allow list ['RS256', 'ES256', 'EdDSA']
  PASS iss 'http://127.0.0.1:22520' == expected 'http://127.0.0.1:22520' (exact string match)
  PASS aud ["https://api.example.com"] contains 'https://api.example.com'
  PASS exp 2026-11-29T11:18:38Z (in 3599s), leeway 30s
  PASS nbf 2026-11-29T10:18:37Z (1s ago)
  INFO typ 'JWT': RFC 9068 JWT access tokens use 'at+jwt', which lets a resource server refuse ID tokens by type
PyJWT 2.15.1 verdict: InvalidAlgorithmError: The specified alg value is not allowed
verdict: REJECT (1 failed)

== 6. A client_credentials token with a 2 s lifetime, checked 3 s later with no leeway
checks:
  PASS alg 'RS256' is on the allow list ['RS256', 'ES256', 'EdDSA']
  PASS kid 1106aaaa... found in http://127.0.0.1:22520/.well-known/jwks.json
  PASS signature verifies with that key
  PASS iss 'http://127.0.0.1:22520' == expected 'http://127.0.0.1:22520' (exact string match)
  PASS aud ["https://api.example.com"] contains 'https://api.example.com'
  FAIL exp 2026-11-29T10:18:39Z (2s ago), leeway 0s
  PASS nbf 2026-11-29T10:18:37Z (4s ago)
  INFO typ 'JWT': RFC 9068 JWT access tokens use 'at+jwt', which lets a resource server refuse ID tokens by type
PyJWT 2.15.1 verdict: ExpiredSignatureError: Signature has expired
verdict: REJECT (1 failed)

== 7. An opaque token: nothing to decode, ask the issuer (introspection on Hydra's admin port)
fingerprint: sha256:ee15b993726e9a31  (safe to quote in tickets and logs)
format: not a JWS (has 2 dot-separated parts, 94 characters): an opaque token.
        Its meaning is known only to the issuer; no local tool can validate it.
prefix: ory_at_ = Ory Hydra access token
introspection: {"active": true, "client_id": "ef014735-e192-4650-b065-f4889cee599d", "sub": "ef014735-e192-4650-b065-f4889cee599d", "scope": "reports.read", "aud": [], "exp": "2026-11-29T11:18:37Z (in 3595s)", "token_type": "Bearer"}
revoked at the issuer: HTTP 200
introspection: {"active": false}
```

### Reading the output

- **Part 0** is the whole point of "don't paste tokens": with no key and no tool beyond `base64`, the payload shows who the token is for (`sub: asha`), which client holds it, what it may do (`scp`) and for how long. Anyone who receives the token can read this and, more importantly, *use* it until `exp`.
- **Part 1** is the baseline. Every check passes, and PyJWT, given the same issuer, audience and algorithm list, agrees. The signature is 512 bytes: Hydra signs with 4096-bit RSA keys ([[11 - JWT Anatomy]]).
- **Part 2: one character.** The resource server expected `http://127.0.0.1:22520/` and the token says `http://127.0.0.1:22520`. Signature, audience and time are all fine; the token is rejected because RFC 9068 demands an exact match. This is the most common reason a freshly deployed API rejects every token, and a decoder website would never show it, because it does not know what the API expects.
- **Part 3: the ID token is genuine and still rejected.** Its signature verifies against Hydra's published keys and its issuer is right. Only the audience check stops it: an ID token's `aud` is the client ID, not the API. Notice that its header says `typ: JWT`, exactly like the access token's, so `typ` cannot tell them apart with Hydra. Also note the different `kid`: Hydra signs ID tokens and JWT access tokens with keys from different key sets, both published in the same JWKS, so a key lookup alone does not tell them apart either (RFC 9068 §5 makes the same point about keys). Without the audience check, this API would accept a token that was never meant for it.
- **Part 4: changing one claim breaks the signature.** The header, `kid` and every claim check except the signature pass. That is why the signature check comes before the claim checks: an attacker controls everything in the payload.
- **Part 5: `alg: none`** fails at the first check, and PyJWT refuses for the same reason (`InvalidAlgorithmError`). The claims checks that "pass" afterwards are meaningless; they describe a forgery.
- **Part 6: expiry.** The token expired 2 seconds before the check. With the default 30-second leeway it would have passed; RFC 9068 allows "a few minutes" at most. Clock skew between the issuer and the API shows up exactly like this, as `exp` or `nbf` failures with otherwise perfect tokens.
- **Part 7: opaque tokens need the issuer.** `ory_at_…` has two dot-separated parts, not three, and decodes to nothing meaningful. The `ory_at_` prefix says which system issued it and what it is. Introspection says `active: true` with its scope and expiry. After a revocation call, introspection says `{"active": false}` and nothing else, which is what RFC 7662 prescribes for inactive tokens ([[09 - Introspection and Revocation]]). A local validator of a JWT would never have noticed that revocation ([[10 - Tokens vs Sessions]]).

## How it looks in Ory

**Hydra token formats** (v26.2.0):

| Token | Format | How to check it |
|---|---|---|
| Access token, default (`strategies.access_token: opaque`) | `ory_at_<random>.<signature>`; prefixes come from `getPrefix` in `fosite/handler/oauth2/strategy_hmacsha_prefixed.go` (`ory_at_`, `ory_rt_` for refresh tokens, `ory_ac_` for authorization codes) | Introspection at `POST /admin/oauth2/introspect` on the admin port |
| Access token, `jwt` strategy (globally, or per client with `access_token_strategy`, field `AccessTokenStrategy` in `client/client.go`) | RS256 JWT, `typ: JWT`, claims `iss`, `sub`, `aud`, `client_id`, `scp` (a list by default, `strategies.jwt.scope_claim`), `ext`, `jti`, `iat`, `nbf`, `exp` | Local validation against `/.well-known/jwks.json`; introspection still works and also reports revocation |
| ID token | RS256 JWT, `typ: JWT`, `aud` = client ID, signed with a key from a different key set than JWT access tokens | Local validation as in OpenID Connect Core §3.1.3.7 ([[02 - ID Tokens and Their Validation]]) |
| Refresh token | Always opaque `ory_rt_…` | Only Hydra; never sent to resource servers |

The configuration schema itself warns about the JWT strategy: its description for `strategies.access_token` reads "jwt is a bad idea, see https://www.ory.sh/docs/oauth2-oidc/jwt-access-token" (`.schema/config.schema.json`). Part 7 versus part 1 shows the trade-off: opaque tokens make revocation immediate and cost an introspection call per request (or per cache period).

> [!warning] `typ: JWT` and RFC 9068
> Hydra's JWT access tokens carry `typ: JWT`, not `at+jwt`. A resource server that follows RFC 9068 §4 to the letter ("reject tokens carrying any other value") rejects every Hydra JWT access token. One that skips the `typ` check must rely on the audience check to refuse Hydra ID tokens, as part 3 shows. Configure APIs to require an API-specific audience, and grant that audience only in access tokens ([[03 - Resource Indicators and Audience]]).

> [!danger] Production-critical
> Hydra's introspection endpoint is on the admin API, and the admin API has no authentication of its own. Anyone who can reach it can introspect any token and call every other admin operation, including creating clients and accepting login requests. Keep port 4445 (here 22521) on a private network or behind an authenticating proxy, and give resource servers access to introspection only ([[11 - Common Hydra Mistakes and Debugging]]).

**Kratos session tokens** (`ory_st_…`) are opaque, like Hydra's opaque tokens. Check one with `GET /sessions/whoami` and the `X-Session-Token` header, never by guessing from its shape ([[05 - Sessions, Cookies and Tokens in Kratos]]). If you need JWTs from Kratos sessions, the tokenizer (`session.whoami.tokenizer.templates`) issues them, signed with keys you provide, and they then follow the rules in this chapter.

**Oathkeeper's `jwt` authenticator** checks only what you configure: issuer and audience only when `trusted_issuers` and `target_audience` are set, `exp` only if present, and never `typ` ([[13 - JWT Validation and Attacks]]). If it sits in front of your APIs, set both, or it will accept Hydra ID tokens as happily as access tokens.

## Failure modes

| Symptom | Likely cause | How to confirm |
|---|---|---|
| Every token rejected after a deploy | Issuer string differs by a trailing slash, scheme (`http`/`https`), port or hostname | Compare the token's `iss` with the resource server's configured issuer, character by character |
| Some tokens rejected, others accepted | Key rotation: the resource server cached an old JWKS and does not know the new `kid` | The failing tokens' `kid` is missing from the cached key set; refetch JWKS ([[07 - Hydra JWKS and Key Rotation]]) |
| ID tokens accepted by the API | No audience check, or the API's audience is the client ID | Present an ID token as in part 3 |
| Fresh tokens rejected as expired or not yet valid | Clock skew between issuer and resource server | Compare `iat`/`nbf` with the resource server's clock; check NTP on both |
| Revoked user still calls the API | JWT access tokens validated locally | Introspect the token: `active: false` at the issuer, accepted by the API |
| "Invalid token" for an `ory_at_` token | A JWT validator given an opaque token | Three parts or two? Introspect instead |
| A strict RFC 9068 library rejects Hydra JWT access tokens | `typ: JWT` instead of `at+jwt` | Decode the header |
| A token found in logs or a ticket | Logging the `Authorization` header, or a debugging habit | Search logs for `ory_at_`, `ory_st_`, `eyJ`; revoke what you find; log fingerprints instead |

## Debugging

1. **Fingerprint first.** Refer to the token by its hash in every message. Ask for the token only through a channel you would trust with a password, and revoke it afterwards if it was a production token.
2. **Two parts or three?** Opaque tokens go to introspection; JWTs can be decoded and validated locally.
3. **Decode the header and claims locally.** Is it the kind of token you think it is (access token versus ID token)? Which issuer, which audience, which `kid`?
4. **Validate with the recipient's exact configuration:** same issuer string, same audience, same algorithm list, same JWKS URL. The first failing check is your answer. If all pass, the recipient is rejecting it for another reason (revocation, scopes, its own policy): read its logs.
5. **Introspect** if the issuer supports it: it tells you whether the token is still active, even for JWTs.
6. **Fix configuration, not tokens.** A rejected token is a symptom. The cure is usually on the issuer side (audience granted, issuer URL) or the recipient side (expected issuer, JWKS caching, leeway).

## When to use which approach

| Situation | Approach |
|---|---|
| "What is in this token?" during development | Local decode (one-liner or `tokcheck.py` on stdin) with a development token |
| "Why does the API reject this token?" | Local validation with the API's exact settings; the first failing check |
| Opaque token, or "is this still valid?" | Introspection at the issuer |
| A production token from a user's device | Do not ask for the token. Ask for its fingerprint, the time, and the request ID; correlate in logs |
| Writing a new resource server | A maintained library configured with an algorithm allow list, issuer, audience and pinned JWKS URL; tests with the seven tokens from this demo |
| Anyone suggests a website | Refuse; offer the local tool |

## Key takeaways

- A token is a credential. Pasting it into a website, chat, ticket, log or command line leaks it (RFC 6750 §5.3). Share a fingerprint instead, and revoke anything that leaked.
- Decoding shows claims; validation decides acceptance; introspection asks the issuer. Only the last two answer "why is it rejected?".
- Check in order: algorithm allow list, key from the trusted issuer, signature, exact `iss`, `aud`, `exp`/`nbf` with small leeway, `typ` where set, then subject and scope.
- An ID token can be genuine, signed by the right issuer and unexpired, and still must be rejected by an API. The audience check is what does it, especially with Hydra, where `typ` is `JWT` for both.
- Opaque Hydra tokens (`ory_at_`) can only be checked by introspection, which lives on Hydra's unauthenticated admin API.
- Use your resource server's own library and configuration to reproduce a rejection; teaching tools explain, libraries decide.

## Common misconceptions

- **"Decoder websites are safe because decoding happens in the browser."** You cannot verify that, the page can change, extensions can read it, and the token has still left your control.
- **"If I can decode it, it is valid."** Decoding needs no key. Part 4's tampered token decodes perfectly.
- **"The signature verified, so the token is good."** Part 3's ID token has a valid signature from the right issuer and is still wrong for the API.
- **"`https://auth.example.com` and `https://auth.example.com/` are the same issuer."** Issuer comparison is exact string comparison.
- **"Opaque tokens are just encrypted JWTs."** Hydra's opaque tokens are random values with a signature; their meaning lives in Hydra's database.
- **"Expired tokens are harmless to share."** Access tokens, maybe. The refresh token or session token next to it in the same log line is not.

## Self-check questions

1. Name three ways a token leaks during a normal debugging session besides a website.
2. What does local validation tell you that decoding does not, and what does introspection tell you that local validation does not?
3. In part 3, which check rejected the ID token, and why could `typ` not do the job with Hydra?
4. Why must the signature check come before trusting any claim?
5. Why is `tokcheck.py` written to read the token from standard input?
6. A resource server accepts some tokens and rejects others from the same issuer, all unexpired, after a key rotation. What is the likely cause and how do you confirm it?

> [!success]- Answers
> 1. Any three of: a chat or ticket message; a screenshot; shell history and the process list when the token is a command-line argument (as in `hydra introspect token the-token`); application or proxy logs of the `Authorization` header; a HAR file or "Copy as cURL" ([[01 - Browser DevTools for Identity]]).
> 2. Local validation tells you whether a specific recipient, with its issuer, audience, algorithms and keys, would accept the token, and which check fails. Introspection tells you whether the issuer still considers the token active, including revocation, and works for opaque tokens.
> 3. The audience check: the ID token's `aud` was the client ID, not `https://api.example.com`. Hydra sets `typ: JWT` on both ID tokens and JWT access tokens, so the type header cannot distinguish them.
> 4. Every claim, and the header, is under the control of whoever made the token. Until the signature verifies with a key that belongs to the trusted issuer, the claims are only assertions, as part 4 shows.
> 5. Command-line arguments are saved in shell history and visible in the process list to other users of the machine. Standard input avoids both.
> 6. The resource server cached the old JWKS and cannot find the new signing key's `kid`. Confirm by decoding the failing tokens' headers and comparing their `kid` with the cached key set and with the issuer's current JWKS.

## Exercises

1. Run the demo. Then rerun scenario 1 with `--audience https://reports.example.com` and with `--leeway 0` after setting your system clock two minutes ahead (in a VM). Record which checks fail.
2. Change Hydra to `strategies.access_token: jwt` globally and `strategies.jwt.scope_claim: both`. Decode a token and note what changed in the claims.
3. Write a Go equivalent of `tokcheck.py` with `go-jose` or `golang-jwt`, configured as a resource server would be, and run it against the same seven tokens. Does your library reject `alg: none` by default, or only because you passed an algorithm list?
4. Add a `--fingerprint-only` mode to `tokcheck.py` and a log-scrubbing filter for your own service that replaces `Authorization` header values with the same fingerprint.
5. In [[Lab 06 - Decoding and Validating Tokens]], repeat the checks for a refresh token and a Kratos session token. What can you learn about each without asking the issuer?

## What changed in your mental model?

Before: a token is a string you paste somewhere to see what is inside, and "valid" means "decodes and isn't expired". After: a token is a live credential that should never travel further than the systems that need it. Its content is self-reported until a signature check with the trusted issuer's key proves otherwise. "Valid" is always "valid *for this recipient*": the same genuine token is accepted by one API and correctly rejected by another. When a token is opaque, or the question is "still valid?", only the issuer can answer.

## Can you explain this to a teammate?

A teammate pastes a production access token into a decoder website and says "it looks fine, the API must be broken." In two minutes, explain what they have leaked, why "looks fine" says nothing about the API's decision, and show them parts 2 and 3 of the demo: two tokens that decode perfectly and are still correctly rejected.

## Red-team this design

> To speed up support, the API gateway logs every rejected request with its full `Authorization` header to the central log system, where all engineers can search it. A team wiki page recommends a popular decoder website for reading them. The reports API validates JWTs with a library using its default settings and the issuer's JWKS URL taken from the token's `iss` claim. Hydra's admin port is reachable from the office network so that support can run `hydra introspect token <token>` from their laptops.

What can go wrong?

> [!success]- Discussion
> - **Tokens in searchable logs:** every engineer, and anyone who compromises the log system, can replay recently rejected tokens. Rejected does not mean dead: a token rejected by one API for audience reasons may be valid at another. Log fingerprints and the failing check instead.
> - **The decoder website** receives live production tokens, and through them personal data in the claims.
> - **Library defaults:** depending on the library, the API may not check `aud` or `iss` at all, and may accept algorithms it should not. Configure the allow list, issuer and audience explicitly.
> - **JWKS from the token's `iss`:** Mallory sets `iss` to her own server, publishes her own key, and signs whatever she likes. That violates RFC 8725 §3.8, and fetching attacker-chosen URLs is SSRF (§3.10). Pin the JWKS URL to the trusted issuer.
> - **Admin port on the office network:** the Hydra admin API is unauthenticated. Anyone on that network can create clients, accept login requests for any subject and introspect any token. `hydra introspect token <token>` also puts tokens in shell history.
> - **Better design:** fingerprints in logs; a local, reviewed inspection tool; explicit library configuration with pinned JWKS; introspection through an authenticated internal endpoint that exposes only introspection; the Hydra admin API on a private network.

## Common interview and system-design question

*"An API returns 401 for a token that 'looks valid'. How do you debug it, and how do you do it safely?"* A strong answer starts with safety: do not paste the token anywhere, use a fingerprint, revoke it if it leaked. It distinguishes opaque tokens (introspect) from JWTs (decode locally, then validate). It walks the checks in order (algorithm allow list, issuer's key by `kid`, signature, exact `iss`, `aud`, `exp`/`nbf` with leeway, `typ`) and names the usual culprits: issuer string mismatch, missing audience, stale JWKS after rotation, clock skew, an ID token used as an access token. Strong candidates mention that RFC 9068 requires `typ: at+jwt`, that some issuers (Hydra) do not set it, and that this makes the audience check essential.

## What to build next

Do exercise 3: writing the validator in the language of your resource servers, and testing it against the seven tokens, is the fastest way to find out what your library really checks. Then read [[03 - Tracing OAuth and OIDC Redirect Chains]], which follows a login through every redirect that produces these tokens.

**Next:** [[03 - Tracing OAuth and OIDC Redirect Chains]]
