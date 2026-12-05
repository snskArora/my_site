#iam-ory #labs #hydra

# Lab 06 - Decoding and validating tokens

> [!abstract] What you will learn
> - How to build a token validator in about 200 lines of Python on top of PyJWT, where PyJWT does only the signature arithmetic and your code makes every decision: which issuer, which key, which algorithm, which claims.
> - The full OpenID Connect ID token check list (issuer, audience, expiry, issue time, nonce, `max_age`, `acr`, `at_hash`) and the RFC 9068 access token check list (`typ`, issuer, audience, expiry, scope), each step proven with a real Hydra v26.2.0 token that passes or fails it.
> - Why the order matters: no claim is believed before the algorithm is on an allow list, the key belongs to the configured issuer, and the signature verifies.
> - How a long-running API caches the issuer's keys, picks up a rotated key on its own, and refuses to be made to refetch keys by every forged token.
> - How to handle Hydra's access tokens, which carry `typ: JWT` instead of `at+jwt`, without opening the door to ID tokens used as access tokens.
> - What an API should answer when a token fails (RFC 6750 `401 invalid_token` versus `403 insufficient_scope`), and why a locally validated JWT stays valid after revocation while an introspected opaque token does not.

## Objective

Write the token validation layer that the rest of the labs rely on, and test it against real tokens. Hydra issues them through a real authorization code flow with PKCE (Proof Key for Code Exchange, [[03 - Authorization Code Flow with PKCE]]). Two consumers check them: a web app acting as an OpenID Connect relying party (RP, the application that receives the ID token) and an API acting as an OAuth resource server (RS, the server that receives the access token). Twenty-four cases (A1 to A6, B1 to B9, C1 to C9) show every check doing its job, and three of them show where a correct validator is still not enough.

[[Lab 03 - Naive JWT Validation and How It Fails]] shows what goes wrong with careless validation. This lab is the other half: what careful validation looks like, written once and reused.

> [!warning] Lab configuration
> Hydra runs with `--dev` and an `http://` issuer on `127.0.0.1` so that Python needs no certificate setup. OpenID Connect requires an `https` issuer ([[02 - ID Tokens and Their Validation]]); in production the validator code is unchanged, only the issuer URL changes. Hydra's admin API (port 23801) has no authentication; it stays on `127.0.0.1`.

## Prerequisites

- [[Lab 00 - Environment Setup]]: Python 3.13 with PyJWT 2.15.1 and cryptography 50.0.2 in a virtual environment, curl, openssl, and the Hydra v26.2.0 binary from `demos/build-ory.sh`. No containers and no Kubernetes.
- Reading: [[13 - JWT Validation and Attacks]] (the attacks), [[02 - ID Tokens and Their Validation]] (OpenID Connect Core §3.1.3.7 step by step) and [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] (what Hydra puts in its tokens). [[02 - Inspecting and Validating Tokens Safely]] covers the debugging side with a similar tool.
- Ports 23800 to 23809 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-06-tokens/`. Create the Python environment once, outside the demo folder so it never ends up in version control:

```bash
cd demos/06-labs/lab-06-tokens
uv venv --python python3 ~/.venvs/iam-lab06 && uv pip install --python ~/.venvs/iam-lab06/bin/python -r requirements.txt
# or: python3 -m venv ~/.venvs/iam-lab06 && ~/.venvs/iam-lab06/bin/pip install -r requirements.txt
export PYTHON=~/.venvs/iam-lab06/bin/python
```

## Architecture

```mermaid
flowchart LR
    subgraph Script["run.sh"]
        B["curl as Asha's browser"]
        LC["login and consent decisions (admin API calls)"]
    end
    subgraph Hydra["Hydra v26.2.0 (issuer http://127.0.0.1:23800)"]
        PUB["public :23800 /oauth2/auth /oauth2/token /.well-known/jwks.json"]
        ADM["admin :23801 clients, keys, introspection"]
    end
    EVIL["Mallory's own Hydra :23802 (another issuer)"]
    RP["web app: validate.py id (relying party)"]
    API["api.example.com :23805: api.py (resource server)"]
    B -->|"authorization code flow with PKCE"| PUB
    LC --> ADM
    PUB -->|"ID token + access token"| RP
    PUB -->|"access token"| API
    EVIL -->|"a token signed by the wrong issuer"| API
    API -->|"JWKS, cached"| PUB
    API -->|"introspection, opaque tokens only"| ADM
```

There are two trust decisions in this picture. The web app trusts exactly one issuer string and the keys published under it, and checks that each ID token was minted for its own `client_id` during the login attempt it started. The API trusts the same issuer and checks that each access token was minted for its own audience, `https://api.example.com`, with the scope the endpoint needs. Neither trusts anything inside a token until the signature has been verified with a key fetched from the configured issuer, never from a URL the token names.

The validation order inside `tokenlib.py`:

```mermaid
flowchart TD
    A["Token from the token response or the Authorization header"] --> O{"Three dot-separated parts?"}
    O -->|"no (opaque)"| I["Introspect at the issuer: active, aud, scope"]
    O -->|yes| B{"alg on the configured allow list?"}
    B -->|no| X["Reject 401 invalid_token"]
    B -->|yes| C{"kid in the cached JWKS? If not, refetch at most once per 30 s"}
    C -->|no| X
    C -->|yes| D{"Key's own alg equals header alg, and signature verifies?"}
    D -->|no| X
    D -->|yes| E{"ID token or access token?"}
    E -->|"ID token"| F["typ not at+jwt, iss exact, aud = our client_id only, azp, exp, iat, nonce, auth_time vs max_age, acr, at_hash"]
    E -->|"access token"| G["typ at+jwt (or JWT in compatibility mode), iss exact, aud contains our resource, exp, nbf"]
    F --> OK["Accept: key the user on iss + sub"]
    G --> S{"Scopes cover the endpoint?"}
    S -->|no| Y["Reject 403 insufficient_scope"]
    S -->|yes| OK
```

### Design decisions in the validator

| Decision | Why | Where it is discussed |
|---|---|---|
| The issuer is configuration, and discovery must echo it exactly | OpenID Connect Discovery 1.0 §4.3: "The issuer value returned MUST be identical to the Issuer URL that was used as the prefix to /.well-known/openid-configuration". A mismatch aborts start-up | [[03 - Discovery, JWKS and Key Rotation]] |
| Keys come only from the configured issuer's `jwks_uri`, never from the token's `iss`, `jku` or `x5u` | RFC 8725 §3.8: the application "MUST validate that the cryptographic keys used for the cryptographic operations in the JWT belong to the issuer". Fetching keys from a URL the token chose lets anyone sign tokens | [[13 - JWT Validation and Attacks]] |
| Algorithm allow list is configuration (`RS256`), and each key is used only with its own `alg` | RFC 8725 §3.1: "each key MUST be used with exactly one algorithm, and this MUST be checked when the cryptographic operation is performed". Stops `none` and RSA-public-key-as-HMAC-secret confusion | [[12 - JWT Algorithms, Keys and JWKS]] |
| Signature first, claims second | Until the signature verifies, the payload is attacker-controlled text | [[02 - ID Tokens and Their Validation]] |
| Unknown `kid`: refetch the JWKS, but at most once per 30 seconds | Picks up a rotated key without a restart, and a flood of tokens with random `kid` values cannot turn the API into a JWKS-fetching amplifier | [[07 - Hydra JWKS and Key Rotation]] |
| ID token: `aud` must contain our `client_id` and nothing untrusted | OpenID Connect Core §3.1.3.7 step 3; stops a token minted for another app being replayed here | [[02 - ID Tokens and Their Validation]] |
| `nonce` compared in constant time against the value stored for this login attempt | Core §3.1.3.7 step 11. Libraries generally do not do it for you | [[05 - state, nonce and PKCE - Who Protects Against What]] |
| `at_hash` checked whenever the access token is at hand | Core §3.1.3.8 and §3.2.2.9: binds the two tokens of one response together | [[02 - ID Tokens and Their Validation]] |
| Access token: `typ` must be `at+jwt`, with an explicit compatibility mode for `JWT` | RFC 9068 §4 requires `at+jwt`. Hydra v26.2.0 sends `JWT`, so the compatibility mode adds a shape check: `client_id` present, no ID-token-only claims | [[11 - JWT Anatomy]], [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| Scope failure is `403 insufficient_scope`, everything else `401 invalid_token` | RFC 6750 §3.1, which RFC 9068 §4 makes mandatory for JWT access tokens | [[10 - Calling APIs with Access Tokens]] |
| Opaque tokens go to introspection, which must also show our audience | An opaque token means nothing locally (RFC 7662). The audience rule is the same as for JWTs | [[09 - Introspection and Revocation]] |
| Leeway 30 seconds | Clock skew between servers. Core and RFC 9068 both allow "some small leeway, usually no more than a few minutes" | [[13 - JWT Validation and Attacks]] |

The access token rules, quoted from RFC 9068 §4: "The resource server MUST verify that the "typ" header value is "at+jwt" or "application/at+jwt" and reject tokens carrying any other value"; the issuer "MUST exactly match the value of the "iss" claim"; the resource server "MUST validate that the "aud" claim contains a resource indicator value corresponding to an identifier the resource server expects for itself"; it "MUST reject any JWT in which the value of "alg" is "none""; "The current time MUST be before the time represented by the "exp" claim"; and "in case of any failure in the validation checks listed above, the authorization server response MUST include the error code "invalid_token"" (the RFC says "authorization server" in that sentence, but the response it describes is the resource server's).

## Step 1: read the library

`requirements.txt`:

```text
pyjwt[crypto]==2.15.1
```

`tokenlib.py` (Python 3.13.5, PyJWT 2.15.1):

```python
"""Validate OpenID Connect ID tokens and OAuth 2.0 access tokens (Lab 06).

PyJWT does the signature arithmetic; every decision about which key, which algorithm and which claims is made here.
"""
import base64
import hashlib
import hmac
import json
import time
import urllib.parse
import urllib.request

import jwt

AT_TYPES = ("at+jwt", "application/at+jwt")


class Invalid(Exception):
    """The token must be rejected. `check` names the step that failed."""

    def __init__(self, check, detail, status=401, error="invalid_token"):
        super().__init__(f"{check}: {detail}")
        self.check, self.detail, self.status, self.error = check, detail, status, error


def get_json(url, form=None, timeout=5):
    data = urllib.parse.urlencode(form).encode() if form else None
    req = urllib.request.Request(url, data=data, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class Issuer:
    """One trusted issuer: its exact identifier, its keys, and the algorithms we accept from it."""

    def __init__(self, issuer, algs=("RS256",), leeway=30, refetch_interval=30, log=print):
        self.issuer, self.algs, self.leeway = issuer, tuple(algs), leeway
        self.refetch_interval, self.log = refetch_interval, log
        meta = get_json(issuer.rstrip("/") + "/.well-known/openid-configuration")
        if meta.get("issuer") != issuer:
            raise ValueError(f"discovery says issuer {meta.get('issuer')!r}, configured {issuer!r}")
        self.jwks_uri = meta["jwks_uri"]
        self.introspection_url = None
        self.keys, self.last_unknown_kid_fetch = {}, float("-inf")
        self._fetch_keys("start-up")

    def _fetch_keys(self, why):
        keys = {}
        for k in get_json(self.jwks_uri)["keys"]:
            if k.get("use", "sig") == "sig" and k.get("kid") and k.get("alg") in self.algs:
                keys[k["kid"]] = jwt.PyJWK(k)
        self.keys = keys
        self.log(f"JWKS fetched ({why}): {len(keys)} usable keys from {self.jwks_uri}")

    def key_for(self, kid):
        if kid not in self.keys:
            since = time.monotonic() - self.last_unknown_kid_fetch
            if since >= self.refetch_interval:
                self.last_unknown_kid_fetch = time.monotonic()
                self._fetch_keys(f"unknown kid {kid[:8]}")
            else:
                self.log(f"unknown kid {kid[:8]}: refetch skipped, last one {since:.0f}s ago (limit {self.refetch_interval}s)")
        if kid not in self.keys:
            raise Invalid("kid", f"{kid!r} is not one of {self.issuer}'s signing keys")
        return self.keys[kid]

    def verify_signature(self, token, trace):
        """Steps that come before believing any claim: format, alg allow list, key lookup, signature."""
        try:
            header = jwt.get_unverified_header(token)
        except jwt.DecodeError as e:
            raise Invalid("format", f"not a JWS compact serialization ({e})")
        alg, kid = header.get("alg"), header.get("kid")
        if alg not in self.algs:
            raise Invalid("alg", f"{alg!r} is not on the allow list {list(self.algs)}")
        if not isinstance(kid, str) or not kid:
            raise Invalid("kid", "missing")
        key = self.key_for(kid)
        if key.algorithm_name != alg:
            raise Invalid("alg", f"key {kid[:8]} is an {key.algorithm_name} key, the header says {alg}")
        trace("alg", f"{alg} is on the allow list, kid {kid[:8]} is a current key of the configured issuer")
        try:
            claims = jwt.decode(token, key, algorithms=[alg], options={
                "verify_signature": True, "verify_exp": False, "verify_nbf": False, "verify_iat": False,
                "verify_aud": False, "verify_iss": False})
        except jwt.InvalidSignatureError:
            raise Invalid("signature", "does not verify: altered, or signed with a different key")
        trace("signature", f"verifies with key {kid[:8]}")
        return header, claims

    def _iss(self, claims, trace):
        if claims.get("iss") != self.issuer:
            raise Invalid("iss", f"{claims.get('iss')!r} is not exactly {self.issuer!r}")
        trace("iss", f"exactly {self.issuer!r}")

    def _time(self, claims, trace, now):
        exp = claims.get("exp")
        if not isinstance(exp, (int, float)):
            raise Invalid("exp", "missing or not a number")
        if now >= exp + self.leeway:
            raise Invalid("exp", f"expired {int(now - exp)}s ago (leeway {self.leeway}s)")
        nbf = claims.get("nbf")
        if isinstance(nbf, (int, float)) and now < nbf - self.leeway:
            raise Invalid("nbf", f"not valid for another {int(nbf - now)}s")
        trace("exp", f"expires in {int(exp - now)}s (leeway {self.leeway}s)")

    def validate_id_token(self, token, client_id, nonce, access_token=None, max_age=None, acr_values=None,
                          trusted_audiences=(), max_iat_age=600, trace=lambda *a: None):
        """OpenID Connect Core 1.0 section 3.1.3.7, in the order: signature first, then claims."""
        now = time.time()
        header, c = self.verify_signature(token, trace)
        if header.get("typ") in AT_TYPES:
            raise Invalid("typ", f"{header['typ']!r} is an access token type, not an ID token")
        self._iss(c, trace)
        aud = c.get("aud")
        auds = aud if isinstance(aud, list) else [aud]
        if client_id not in auds:
            raise Invalid("aud", f"{json.dumps(aud)} does not contain our client_id {client_id[:8]}")
        extra = [a for a in auds if a != client_id and a not in trusted_audiences]
        if extra:
            raise Invalid("aud", f"untrusted extra audiences {extra}")
        if "azp" in c and c["azp"] != client_id:
            raise Invalid("azp", f"{c['azp']!r} is not our client_id")
        trace("aud", f"contains our client_id {client_id[:8]} and nothing else")
        self._time(c, trace, now)
        iat = c.get("iat")
        if not isinstance(iat, (int, float)) or iat > now + self.leeway or now - iat > max_iat_age:
            raise Invalid("iat", f"{iat!r} is missing, in the future or older than {max_iat_age}s")
        trace("iat", f"issued {int(now - iat)}s ago (limit {max_iat_age}s)")
        if not hmac.compare_digest(str(c.get("nonce", "")).encode(), nonce.encode()):
            raise Invalid("nonce", f"{c.get('nonce')!r} is not the nonce stored for this login attempt")
        trace("nonce", "matches the value stored before the redirect")
        if max_age is not None:
            at = c.get("auth_time")
            if not isinstance(at, (int, float)):
                raise Invalid("auth_time", "max_age was sent but auth_time is missing")
            if now - at > max_age + self.leeway:
                raise Invalid("auth_time", f"user authenticated {int(now - at)}s ago, max_age is {max_age}s: re-authenticate")
            trace("auth_time", f"{int(now - at)}s ago, within max_age {max_age}s")
        if acr_values:
            if c.get("acr") not in acr_values:
                raise Invalid("acr", f"{c.get('acr')!r} is not one of the requested {list(acr_values)}")
            trace("acr", f"{c['acr']!r} is acceptable")
        if access_token is not None:
            if "at_hash" not in c:
                raise Invalid("at_hash", "an access token came with this ID token but at_hash is missing")
            digest = {"256": hashlib.sha256, "384": hashlib.sha384, "512": hashlib.sha512}[header["alg"][-3:]]
            want = b64url(digest(access_token.encode("ascii")).digest()[:digest().digest_size // 2])
            if not hmac.compare_digest(want, c["at_hash"]):
                raise Invalid("at_hash", "the access token is not the one issued with this ID token")
            trace("at_hash", "left half of SHA-256(access token) matches")
        return c

    def validate_access_token(self, token, audience, required_scopes=(), allow_typ_jwt=False, trace=lambda *a: None):
        """RFC 9068 section 4, plus the scope decision of RFC 6750 section 3.1."""
        now = time.time()
        if token.count(".") != 2:
            return self.introspect(token, audience, required_scopes, trace)
        header, c = self.verify_signature(token, trace)
        typ = header.get("typ")
        if typ in AT_TYPES:
            trace("typ", f"{typ!r}: explicitly typed access token")
        elif allow_typ_jwt and typ == "JWT":
            id_only = sorted({"nonce", "at_hash", "auth_time", "c_hash"} & c.keys())
            if id_only or "client_id" not in c:
                raise Invalid("typ", f"typ 'JWT' and shaped like an ID token (has {id_only}, client_id {'present' if 'client_id' in c else 'missing'})")
            trace("typ", "'JWT' accepted in compatibility mode: has client_id, no ID-token-only claims")
        else:
            raise Invalid("typ", f"{typ!r} is not 'at+jwt' (RFC 9068 section 4)")
        self._iss(c, trace)
        aud = c.get("aud")
        auds = aud if isinstance(aud, list) else [aud]
        if audience not in auds:
            raise Invalid("aud", f"{json.dumps(aud)} does not contain {audience!r}")
        trace("aud", f"contains {audience!r}")
        self._time(c, trace, now)
        return self._scopes(c, c.get("scp", c.get("scope", "")), required_scopes, trace)

    def _scopes(self, c, granted, required, trace):
        granted = set(granted.split() if isinstance(granted, str) else granted or [])
        missing = sorted(set(required) - granted)
        if missing:
            raise Invalid("scope", f"granted {sorted(granted)}, missing {missing}", status=403, error="insufficient_scope")
        trace("scope", f"granted {sorted(granted)} covers {sorted(required)}")
        return c

    def introspect(self, token, audience, required_scopes, trace):
        """RFC 7662: an opaque token means nothing locally, so ask the issuer."""
        if not self.introspection_url:
            raise Invalid("format", "opaque token and no introspection endpoint configured")
        r = get_json(self.introspection_url, {"token": token})
        if not r.get("active"):
            raise Invalid("active", "introspection says active=false (expired, revoked or unknown)")
        if r.get("iss") not in (None, self.issuer):
            raise Invalid("iss", f"introspection iss {r.get('iss')!r}")
        trace("active", f"introspection: active, client_id {str(r.get('client_id'))[:8]}, token_type {r.get('token_type')}")
        aud = r.get("aud") or []
        if audience not in aud:
            raise Invalid("aud", f"introspection aud {aud} does not contain {audience!r}")
        trace("aud", f"introspection aud contains {audience!r}")
        return self._scopes(r, r.get("scope", ""), required_scopes, trace)
```

Read it in this order and answer each question before moving on:

1. **`Issuer.__init__`**: where does the list of keys come from, and what makes start-up fail? (From the `jwks_uri` in the discovery document of the configured issuer. Start-up fails if discovery reports a different `issuer` string, even one that differs only by a trailing slash.)
2. **`_fetch_keys`**: which keys are kept? (Only signing keys with a `kid` whose own `alg` is on the allow list. A JWK that says `"alg": "RS256"` can never be used to check an `HS256` or `ES256` signature.)
3. **`key_for`**: what happens on an unknown `kid` twice in a row? (The first one triggers a refetch; the second, within 30 seconds, does not. The token is rejected either way if the key is still unknown.)
4. **`verify_signature`**: which options are turned off in `jwt.decode`, and why is that safe here? (Every claim check is off; PyJWT checks only the signature with the one key and the one algorithm passed in. The claim checks follow in this file, with messages that say which step failed. Turning them off is safe only because nothing returns the claims without running them.)
5. **`validate_id_token`**: which checks depend on the login attempt rather than on the token? (`nonce`, `max_age`, `acr_values` and the access token for `at_hash`. They come from what the app stored before redirecting the browser, so a library cannot do them for you.)
6. **`validate_access_token`**: what does compatibility mode refuse? (A `typ: JWT` token without `client_id`, or with any of `nonce`, `at_hash`, `auth_time`, `c_hash`. Hydra's access tokens always carry `client_id` and its ID tokens never do, so this separates the two even without `at+jwt`.)

## Step 2: read the two consumers

`validate.py` is the web app's view (`id`) and the API's view (`access`) as a command-line tool that prints every check. The token comes on stdin, never as an argument, so it never lands in shell history:

```python
#!/usr/bin/env python3
"""Validate one token read from stdin and print every check. Usage:
  validate.py id     --issuer URL --client-id ID --nonce N [--access-token-file F] [--max-age S] [--acr V]
  validate.py access --issuer URL --audience A [--scope S ...] [--allow-typ-jwt] [--introspect URL]
"""
import argparse
import hashlib
import sys

import tokenlib

ap = argparse.ArgumentParser(usage=__doc__)
ap.add_argument("kind", choices=["id", "access"])
ap.add_argument("--issuer", required=True)
ap.add_argument("--client-id")
ap.add_argument("--nonce")
ap.add_argument("--access-token-file")
ap.add_argument("--max-age", type=int)
ap.add_argument("--acr", action="append")
ap.add_argument("--audience")
ap.add_argument("--scope", action="append", default=[])
ap.add_argument("--allow-typ-jwt", action="store_true")
ap.add_argument("--introspect")
ap.add_argument("--leeway", type=int, default=30)
a = ap.parse_args()

token = sys.stdin.read().strip()
print(f"  token sha256:{hashlib.sha256(token.encode()).hexdigest()[:12]}  ({len(token)} chars, {token.count('.') + 1} parts)")
iss = tokenlib.Issuer(a.issuer, leeway=a.leeway, log=lambda m: print("  [jwks] " + m) if "start-up" not in m else None)
iss.introspection_url = a.introspect
trace = lambda check, msg: print(f"  PASS {check:<9} {msg}")
try:
    if a.kind == "id":
        at = open(a.access_token_file).read().strip() if a.access_token_file else None
        c = iss.validate_id_token(token, a.client_id, a.nonce, access_token=at, max_age=a.max_age,
                                  acr_values=a.acr, trace=trace)
    else:
        c = iss.validate_access_token(token, a.audience, a.scope, allow_typ_jwt=a.allow_typ_jwt, trace=trace)
    print(f"  ACCEPT  sub={c.get('sub')!r}")
except tokenlib.Invalid as e:
    print(f"  FAIL {e.check:<9} {e.detail}")
    print(f"  REJECT  ({e.status} {e.error})")
```

`api.py` is `api.example.com`: one endpoint, `GET /reports`, which needs the `reports.read` scope. It keeps one `Issuer` object for its whole life, so it shows key caching and rotation, which a fresh process per token cannot:

```python
#!/usr/bin/env python3
"""api.example.com: one protected endpoint, GET /reports, which needs the reports.read scope.

Usage: api.py ISSUER INTROSPECTION_URL PORT
"""
import http.server
import json
import sys
import time

import tokenlib

ISSUER, INTROSPECT, PORT = sys.argv[1], sys.argv[2], int(sys.argv[3])
AUDIENCE, REALM = "https://api.example.com", "api.example.com"


def log(msg):
    print("[api] " + msg, flush=True)


issuer = tokenlib.Issuer(ISSUER, refetch_interval=30, log=log)
issuer.introspection_url = INTROSPECT


class Handler(http.server.BaseHTTPRequestHandler):
    def reply(self, status, body, challenge=None):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        if challenge:
            self.send_header("WWW-Authenticate", challenge)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != "/reports":
            return self.reply(404, {"error": "not found"})
        scheme, _, token = self.headers.get("Authorization", "").partition(" ")
        if scheme.lower() != "bearer" or not token:
            log("GET /reports -> 401 (no bearer token)")
            return self.reply(401, {"error": "authentication required"}, f'Bearer realm="{REALM}"')
        try:
            c = issuer.validate_access_token(token.strip(), AUDIENCE, ["reports.read"], allow_typ_jwt=True)
        except tokenlib.Invalid as e:
            log(f"GET /reports -> {e.status} {e.error} ({e.check}: {e.detail})")
            extra = ', scope="reports.read"' if e.error == "insufficient_scope" else ""
            return self.reply(e.status, {"error": e.error},
                              f'Bearer realm="{REALM}", error="{e.error}", error_description="{e.check} check failed"{extra}')
        log(f"GET /reports -> 200 sub={str(c.get('sub'))[:8]} client_id={str(c.get('client_id'))[:8]} exp_in={int(c['exp'] - time.time())}s")
        self.reply(200, {"reports": ["q3-revenue"], "for": c.get("sub")})

    def log_message(self, *args):
        pass


log(f"listening on http://127.0.0.1:{PORT}, audience {AUDIENCE}, issuer {ISSUER}")
http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
```

The challenge header follows RFC 6750 §3.1: a request without any credentials gets a bare `Bearer realm="…"` because "If the request lacks any authentication information … the resource server SHOULD NOT include an error code or other error information"; a bad token gets `error="invalid_token"` with 401; a valid token with too little scope gets `error="insufficient_scope"` with 403 and the `scope` it needed.

## Step 3: the configuration

`hydra.yml`, the real issuer:

```yaml
dsn: memory
serve:
  public: {host: 127.0.0.1, port: 23800}
  admin: {host: 127.0.0.1, port: 23801}
urls:
  self: {issuer: http://127.0.0.1:23800}
  login: http://127.0.0.1:23809/login
  consent: http://127.0.0.1:23809/consent
log:
  level: warn
  format: json
secrets:
  system: ["lab-06-demo-system-secret-32-chars"]
```

`mallory.yml`, a second Hydra that Mallory controls. Same software, its own keys, its own issuer URL:

```yaml
dsn: memory
serve:
  public: {host: 127.0.0.1, port: 23802}
  admin: {host: 127.0.0.1, port: 23803}
urls:
  self: {issuer: http://127.0.0.1:23802}
  login: http://127.0.0.1:23809/login
  consent: http://127.0.0.1:23809/consent
log:
  level: warn
  format: json
secrets:
  system: ["mallorys-own-hydra-secret-32-chars"]
```

The clients are created by `run.sh` through Hydra's admin API:

| Client | Grant | Scope | Access token | Used in |
|---|---|---|---|---|
| `web` | authorization code + refresh, confidential | `openid reports.read`, audience `https://api.example.com` | JWT | Logins 1 and 2 (A, B, C2, C9) |
| `wiki` | authorization code | `openid` | opaque | The foreign ID token (A3) |
| `batch` | client credentials | `reports.read audit.read` | JWT | B8, C3, C5 |
| `batch-short` | client credentials, 2 s token lifetime | `reports.read` | JWT | B7, C4 |
| `legacy` | client credentials | `reports.read` | opaque (`ory_at_…`) | C7, C8 |
| `mallory` (on Mallory's Hydra) | client credentials | `reports.read`, audience `https://api.example.com` | JWT | B9, C6 |

## Step 4: read the run script

`run.sh` starts both Hydras, creates the clients, performs three logins (two for `web`, one for `wiki`), collects five client credentials tokens, then runs the three sections:

```bash
#!/usr/bin/env bash
# Lab 06: real tokens from Hydra, validated by tokenlib.py as a relying party (ID tokens) and as an API (access tokens).
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
PY=${PYTHON:-python3}
export PYTHONDONTWRITEBYTECODE=1
$PY -c 'import jwt' 2>/dev/null || { echo "needs PyJWT with cryptography: pip install -r requirements.txt, or set PYTHON"; exit 1; }
PUB=http://127.0.0.1:23800 ADM=http://127.0.0.1:23801 EVIL=http://127.0.0.1:23802 EVILADM=http://127.0.0.1:23803
API=http://127.0.0.1:23805 CB=http://127.0.0.1:23809/cb AUD=https://api.example.com
WORK=$(mktemp -d -p . tmp.XXXX); chmod 700 "$WORK"
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null; rm -rf "$WORK"' EXIT
$BIN/hydra serve all --dev --sqa-opt-out -c hydra.yml > "$WORK/hydra.log" 2>&1 & PIDS+=($!)
$BIN/hydra serve all --dev --sqa-opt-out -c mallory.yml > "$WORK/mallory.log" 2>&1 & PIDS+=($!)
for u in $ADM $EVILADM; do until curl -sf $u/health/ready > /dev/null; do sleep 0.2; done; done
echo "hydra $($BIN/hydra version | awk '/^Version/{print $2}'), $($PY -c 'import sys,jwt,cryptography; print("Python", sys.version.split()[0], "PyJWT", jwt.__version__, "cryptography", cryptography.__version__)')"

j() { $PY -c "import sys,json; print(json.load(sys.stdin)$1)"; }
q() { $PY -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)[sys.argv[2]][0])' "$1" "$2"; }
client() { curl -s -X POST "$1/admin/clients" -H 'Content-Type: application/json' -d "$2"; }
cc_token() { curl -s -u "$2" "$1/oauth2/token" -d grant_type=client_credentials -d "scope=$3" -d "audience=$AUD" | j '["access_token"]'; }
j_list() { $PY -c 'import sys,json; print(json.dumps(sys.stdin.read().split()))'; }
creds() { echo "$1" | $PY -c 'import sys,json; d=json.load(sys.stdin); print(d["client_id"] + ":" + d["client_secret"])'; }

WEB=$(client $ADM '{"client_name":"web","grant_types":["authorization_code","refresh_token"],"response_types":["code"],
  "scope":"openid reports.read","redirect_uris":["'$CB'"],"audience":["'$AUD'"],"access_token_strategy":"jwt"}')
OTHER=$(client $ADM '{"client_name":"wiki","grant_types":["authorization_code"],"response_types":["code"],
  "scope":"openid","redirect_uris":["'$CB'"]}')
BATCH=$(client $ADM '{"client_name":"batch","grant_types":["client_credentials"],"scope":"reports.read audit.read",
  "audience":["'$AUD'"],"access_token_strategy":"jwt"}')
SHORT=$(client $ADM '{"client_name":"batch-short","grant_types":["client_credentials"],"scope":"reports.read",
  "audience":["'$AUD'"],"access_token_strategy":"jwt","client_credentials_grant_access_token_lifespan":"2s"}')
LEGACY=$(client $ADM '{"client_name":"legacy","grant_types":["client_credentials"],"scope":"reports.read",
  "audience":["'$AUD'"],"access_token_strategy":"opaque"}')
MAL=$(client $EVILADM '{"client_name":"mallory","grant_types":["client_credentials"],"scope":"reports.read",
  "audience":["'$AUD'"],"access_token_strategy":"jwt"}')
WEB_ID=$(echo "$WEB" | j '["client_id"]')

# login CLIENT_JSON NONCE OUT SCOPE: authorization code flow with PKCE; curl is the browser, the login and consent
# decisions go straight to Hydra's admin API (Lab 09 replaces that with Kratos).
login() {
  local id secret ver ch jar loc
  id=$(echo "$1" | j '["client_id"]'); secret=$(echo "$1" | j '["client_secret"]'); jar=$WORK/jar.$3
  ver=$($PY -c 'import secrets; print(secrets.token_urlsafe(32))')
  ch=$(printf %s "$ver" | openssl dgst -sha256 -binary | basenc --base64url | tr -d '=')
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -c $jar -b $jar "$PUB/oauth2/auth?response_type=code&client_id=$id&redirect_uri=$CB&scope=${4// /+}&state=st-$3-0123456789&nonce=$2$( [ "$4" != openid ] && echo "&audience=$AUD")&code_challenge=$ch&code_challenge_method=S256")
  loc=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/login/accept?login_challenge=$(q "$loc" login_challenge)" -d '{"subject":"asha"}' | j '["redirect_to"]')
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -c $jar -b $jar "$loc")
  loc=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/consent/accept?consent_challenge=$(q "$loc" consent_challenge)" \
    -d '{"grant_scope":'"$(printf %s "$4" | j_list)"',"grant_access_token_audience":'"$( [ "$4" != openid ] && echo '["'$AUD'"]' || echo '[]')"'}' | j '["redirect_to"]')
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -c $jar -b $jar "$loc")
  curl -s -u "$id:$secret" $PUB/oauth2/token -d grant_type=authorization_code -d "code=$(q "$loc" code)" \
    -d "redirect_uri=$CB" -d "code_verifier=$ver" > $WORK/$3.json
  j '["id_token"]' < $WORK/$3.json > $WORK/$3.idt
  j '.get("access_token","")' < $WORK/$3.json > $WORK/$3.at
}
login "$WEB" n-login1-4f1c9a7e login1 "openid reports.read"
login "$WEB" n-login2-b83d02c5 login2 "openid reports.read"
login "$OTHER" n-wiki-77aa01de wiki openid
cc_token $PUB "$(creds "$SHORT")" reports.read > $WORK/short
cc_token $PUB "$(creds "$BATCH")" audit.read > $WORK/audit
cc_token $EVIL "$(creds "$MAL")" reports.read > $WORK/mallory

V="$PY validate.py"
IDV=(id --issuer $PUB --client-id $WEB_ID)
ATV=(access --issuer $PUB --audience $AUD --scope reports.read)
step() { printf '\n== %s\n' "$1"; }
forge() { $PY - "$@" <<'PYEOF'
import sys, base64, json, hmac, hashlib, urllib.request
mode, path = sys.argv[1], sys.argv[2]
h, p, s = open(path).read().strip().split(".")
enc = lambda d: base64.urlsafe_b64encode(json.dumps(d, separators=(",", ":")).encode()).rstrip(b"=").decode()
dec = lambda x: json.loads(base64.urlsafe_b64decode(x + "=" * (-len(x) % 4)))
if mode == "sub":
    c = dec(p); c["sub"] = "ravi"; print(h + "." + enc(c) + "." + s)
elif mode == "none":
    print(enc({"alg": "none", "typ": "JWT"}) + "." + p + ".")
elif mode == "hs256":
    jwk = json.load(urllib.request.urlopen(sys.argv[3]))["keys"][0]
    secret = json.dumps(jwk).encode()
    hdr = enc({"alg": "HS256", "kid": dec(h)["kid"], "typ": "JWT"})
    sig = base64.urlsafe_b64encode(hmac.new(secret, f"{hdr}.{p}".encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
    print(f"{hdr}.{p}.{sig}")
PYEOF
}

echo; echo "== 0. The ID token and access token from login 1, decoded (no key needed: anyone holding them can read this)"
for t in idt at; do cut -d. -f1,2 $WORK/login1.$t | tr '.' '\n' | tr '_-' '/+' | $PY -c '
import sys, base64, json
for line in sys.stdin:
    s = line.strip(); print("  " + json.dumps(json.loads(base64.b64decode(s + "=" * (-len(s) % 4))), sort_keys=True))'; done

echo; echo "######## A. The web app (relying party) validates ID tokens: OpenID Connect Core 3.1.3.7"
step "A1. Login 1's ID token, with login 1's nonce and access token"
$V "${IDV[@]}" --nonce n-login1-4f1c9a7e --access-token-file $WORK/login1.at < $WORK/login1.idt
step "A2. Login 1's ID token replayed into login 2's browser session (login 2's nonce)"
$V "${IDV[@]}" --nonce n-login2-b83d02c5 < $WORK/login1.idt
step "A3. An ID token Hydra issued to the wiki app, presented to the web app (token substitution)"
$V "${IDV[@]}" --nonce n-wiki-77aa01de < $WORK/wiki.idt
step "A4. Login 1's ID token paired with login 2's access token"
$V "${IDV[@]}" --nonce n-login1-4f1c9a7e --access-token-file $WORK/login2.at < $WORK/login1.idt
step "A5. The app asked for max_age=1 (re-authentication within 1 s); validated 2 s later"
sleep 2
$V "${IDV[@]}" --nonce n-login1-4f1c9a7e --max-age 1 --leeway 0 < $WORK/login1.idt
step "A6. The app requires acr=aal2 (second factor); the login app accepted the login without setting acr"
$V "${IDV[@]}" --nonce n-login1-4f1c9a7e --acr aal2 < $WORK/login1.idt

echo; echo "######## B. The API (resource server) validates access tokens: RFC 9068 section 4"
step "B1. Login 1's JWT access token, strict RFC 9068"
$V "${ATV[@]}" < $WORK/login1.at
step "B2. Same token, compatibility mode for Hydra's typ JWT (--allow-typ-jwt)"
$V "${ATV[@]}" --allow-typ-jwt < $WORK/login1.at
step "B3. Login 1's ID token sent to the API as a bearer token (compatibility mode)"
$V "${ATV[@]}" --allow-typ-jwt < $WORK/login1.idt
step "B4. Access token with one claim edited (sub asha -> ravi), signature kept"
forge sub $WORK/login1.at | $V "${ATV[@]}" --allow-typ-jwt
step "B5. Forged token with alg none"
forge none $WORK/login1.at | $V "${ATV[@]}" --allow-typ-jwt
step "B6. Forged token with alg HS256, HMAC keyed with Hydra's public JWK (algorithm confusion)"
forge hs256 $WORK/login1.at $PUB/.well-known/jwks.json | $V "${ATV[@]}" --allow-typ-jwt
step "B7. client_credentials token with a 2 s lifetime, checked a few seconds after it expired, no leeway"
sleep 1
$V "${ATV[@]}" --allow-typ-jwt --leeway 0 < $WORK/short
step "B8. Token granted only audit.read, calling an endpoint that needs reports.read"
$V "${ATV[@]}" --allow-typ-jwt < $WORK/audit
step "B9. Token from Mallory's own Hydra: valid signature, right audience, wrong issuer"
$V "${ATV[@]}" --allow-typ-jwt < $WORK/mallory

echo; echo "######## C. The same rules inside api.example.com, seen over HTTP"
$PY -u api.py $PUB $ADM/admin/oauth2/introspect 23805 > $WORK/api.log 2>&1 & PIDS+=($!)
until curl -s -o /dev/null $API/; do sleep 0.2; done
LOGPOS=$(wc -l < $WORK/api.log)
call() { # call LABEL [curl args]: prints status, WWW-Authenticate and body, then the API's log lines
  local label=$1; shift
  printf '\n== %s\n' "$label"
  curl -s -D $WORK/h -o $WORK/b "$@" $API/reports
  awk 'NR==1{sub(/\r/,""); print "  " $0}' $WORK/h; grep -i '^www-authenticate' $WORK/h | tr -d '\r' | sed 's/^/  /'
  echo "  body: $(cat $WORK/b)"; sleep 0.2
  tail -n +"$((LOGPOS + 1))" $WORK/api.log | sed 's/^/    /'; LOGPOS=$(wc -l < $WORK/api.log)
}
tail -n +1 $WORK/api.log | sed 's/^/    /'
call "C1. No Authorization header"
call "C2. Login 1's access token" -H "Authorization: Bearer $(cat $WORK/login1.at)"
call "C3. Token without reports.read" -H "Authorization: Bearer $(cat $WORK/audit)"
call "C4. The 2 s token from B7, now about 5 s past exp: inside the API's 30 s leeway" -H "Authorization: Bearer $(cat $WORK/short)"
printf '\n== C5. Ravi rotates Hydra'"'"'s access token signing key, a new token is issued\n'
curl -s -X POST $ADM/admin/keys/hydra.jwt.access-token -H 'Content-Type: application/json' -d '{"alg":"RS256","use":"sig"}' \
  | j '["keys"][0]["kid"]' | sed 's/^\(........\).*/  new kid \1... (Hydra signs with the newest key at once)/'
cc_token $PUB "$(creds "$BATCH")" reports.read > $WORK/rotated
call "C5 (continued). A token signed with the new key" -H "Authorization: Bearer $(cat $WORK/rotated)"
call "C6. Mallory's token right after (unknown kid again)" -H "Authorization: Bearer $(cat $WORK/mallory)"
cc_token $PUB "$(creds "$LEGACY")" reports.read > $WORK/opaque
call "C7. Opaque token (ory_at_...): validated by introspection" -H "Authorization: Bearer $(cat $WORK/opaque)"
curl -s -u "$(creds "$LEGACY")" $PUB/oauth2/revoke -d "token=$(cat $WORK/opaque)" -o /dev/null -w '  revoked at Hydra: HTTP %{http_code}\n'
call "C8. Same opaque token after revocation" -H "Authorization: Bearer $(cat $WORK/opaque)"
curl -s -X DELETE "$ADM/admin/oauth2/auth/sessions/consent?subject=asha&all=true" -o /dev/null -w '\n  Asha'"'"'s consent revoked at Hydra (all clients): HTTP %{http_code}\n'
curl -s -d "token=$(cat $WORK/login1.at)" $ADM/admin/oauth2/introspect | j '["active"]' | sed 's/^/  introspection of login 1'"'"'s access token: active=/'
call "C9. Login 1's JWT access token after the revocation (validated locally)" -H "Authorization: Bearer $(cat $WORK/login1.at)"
```

The `login` function is the whole authorization code flow with PKCE in about a dozen lines. curl plays the browser and keeps Hydra's cookies in a jar. Hydra redirects to the login URL with a `login_challenge`, and instead of a login page the script accepts the login for subject `asha` through `PUT /admin/oauth2/auth/requests/login/accept`. The consent step works the same way through `PUT /admin/oauth2/auth/requests/consent/accept`. Hydra then redirects to the callback with a `code`, and the token request sends the `code_verifier`. [[03 - The Login and Consent Challenge Flow]] explains each redirect; [[Lab 08 - Hydra Authorization Code with PKCE]] does the same flow with a real login page and a real browser.

The `forge` helper builds three hostile tokens from a real one: an edited `sub` with the original signature, an `alg: none` token with an empty signature, and an `HS256` token whose HMAC key is the JSON text of Hydra's public signing key, the classic algorithm confusion attack ([[13 - JWT Validation and Attacks]]).

## Step 5: run it

```bash
./run.sh
```

Output (Hydra v26.2.0, Python 3.13.5, PyJWT 2.15.1, cryptography 50.0.2, curl 8.14.1, captured 2026-11-29):

```text
hydra v26.2.0, Python 3.13.5 PyJWT 2.15.1 cryptography 50.0.2

== 0. The ID token and access token from login 1, decoded (no key needed: anyone holding them can read this)
  {"alg": "RS256", "kid": "b443b688-e6e7-42b4-be17-c0b6e937324e", "typ": "JWT"}
  {"at_hash": "7yGa9-T6jUA0talpv-kjwg", "aud": ["ff6a7ebb-2c1e-4157-acea-22030644fb63"], "auth_time": 1795973850, "exp": 1795977451, "iat": 1795973851, "iss": "http://127.0.0.1:23800", "jti": "ca18ae85-6169-4019-9b4b-1b5c004a35ba", "nonce": "n-login1-4f1c9a7e", "rat": 1795973850, "sid": "b0e150f1-7190-401b-8285-10d622413d24", "sub": "asha"}
  {"alg": "RS256", "kid": "2792e35a-3282-47a0-9cec-7187e6569d30", "typ": "JWT"}
  {"aud": ["https://api.example.com"], "client_id": "ff6a7ebb-2c1e-4157-acea-22030644fb63", "exp": 1795977452, "ext": {}, "iat": 1795973851, "iss": "http://127.0.0.1:23800", "jti": "42054299-c371-4f61-9053-2340ce1daa57", "nbf": 1795973851, "scp": ["openid", "reports.read"], "sub": "asha"}

######## A. The web app (relying party) validates ID tokens: OpenID Connect Core 3.1.3.7

== A1. Login 1's ID token, with login 1's nonce and access token
  token sha256:41aeea27291b  (1207 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid b443b688 is a current key of the configured issuer
  PASS signature verifies with key b443b688
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains our client_id ff6a7ebb and nothing else
  PASS exp       expires in 3597s (leeway 30s)
  PASS iat       issued 2s ago (limit 600s)
  PASS nonce     matches the value stored before the redirect
  PASS at_hash   left half of SHA-256(access token) matches
  ACCEPT  sub='asha'

== A2. Login 1's ID token replayed into login 2's browser session (login 2's nonce)
  token sha256:41aeea27291b  (1207 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid b443b688 is a current key of the configured issuer
  PASS signature verifies with key b443b688
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains our client_id ff6a7ebb and nothing else
  PASS exp       expires in 3597s (leeway 30s)
  PASS iat       issued 2s ago (limit 600s)
  FAIL nonce     'n-login1-4f1c9a7e' is not the nonce stored for this login attempt
  REJECT  (401 invalid_token)

== A3. An ID token Hydra issued to the wiki app, presented to the web app (token substitution)
  token sha256:8b11b81dc504  (1204 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid b443b688 is a current key of the configured issuer
  PASS signature verifies with key b443b688
  PASS iss       exactly 'http://127.0.0.1:23800'
  FAIL aud       ["e0f3fa79-87b1-443c-be7c-52ad5f1a1688"] does not contain our client_id ff6a7ebb
  REJECT  (401 invalid_token)

== A4. Login 1's ID token paired with login 2's access token
  token sha256:41aeea27291b  (1207 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid b443b688 is a current key of the configured issuer
  PASS signature verifies with key b443b688
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains our client_id ff6a7ebb and nothing else
  PASS exp       expires in 3596s (leeway 30s)
  PASS iat       issued 3s ago (limit 600s)
  PASS nonce     matches the value stored before the redirect
  FAIL at_hash   the access token is not the one issued with this ID token
  REJECT  (401 invalid_token)

== A5. The app asked for max_age=1 (re-authentication within 1 s); validated 2 s later
  token sha256:41aeea27291b  (1207 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid b443b688 is a current key of the configured issuer
  PASS signature verifies with key b443b688
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains our client_id ff6a7ebb and nothing else
  PASS exp       expires in 3594s (leeway 0s)
  PASS iat       issued 5s ago (limit 600s)
  PASS nonce     matches the value stored before the redirect
  FAIL auth_time user authenticated 6s ago, max_age is 1s: re-authenticate
  REJECT  (401 invalid_token)

== A6. The app requires acr=aal2 (second factor); the login app accepted the login without setting acr
  token sha256:41aeea27291b  (1207 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid b443b688 is a current key of the configured issuer
  PASS signature verifies with key b443b688
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains our client_id ff6a7ebb and nothing else
  PASS exp       expires in 3594s (leeway 30s)
  PASS iat       issued 5s ago (limit 600s)
  PASS nonce     matches the value stored before the redirect
  FAIL acr       None is not one of the requested ['aal2']
  REJECT  (401 invalid_token)

######## B. The API (resource server) validates access tokens: RFC 9068 section 4

== B1. Login 1's JWT access token, strict RFC 9068
  token sha256:ef219af7e4fa  (1137 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid 2792e35a is a current key of the configured issuer
  PASS signature verifies with key 2792e35a
  FAIL typ       'JWT' is not 'at+jwt' (RFC 9068 section 4)
  REJECT  (401 invalid_token)

== B2. Same token, compatibility mode for Hydra's typ JWT (--allow-typ-jwt)
  token sha256:ef219af7e4fa  (1137 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid 2792e35a is a current key of the configured issuer
  PASS signature verifies with key 2792e35a
  PASS typ       'JWT' accepted in compatibility mode: has client_id, no ID-token-only claims
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains 'https://api.example.com'
  PASS exp       expires in 3595s (leeway 30s)
  PASS scope     granted ['openid', 'reports.read'] covers ['reports.read']
  ACCEPT  sub='asha'

== B3. Login 1's ID token sent to the API as a bearer token (compatibility mode)
  token sha256:41aeea27291b  (1207 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid b443b688 is a current key of the configured issuer
  PASS signature verifies with key b443b688
  FAIL typ       typ 'JWT' and shaped like an ID token (has ['at_hash', 'auth_time', 'nonce'], client_id missing)
  REJECT  (401 invalid_token)

== B4. Access token with one claim edited (sub asha -> ravi), signature kept
  token sha256:76c90606fb76  (1137 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid 2792e35a is a current key of the configured issuer
  FAIL signature does not verify: altered, or signed with a different key
  REJECT  (401 invalid_token)

== B5. Forged token with alg none
  token sha256:d6edd69fdcc5  (393 chars, 3 parts)
  FAIL alg       'none' is not on the allow list ['RS256']
  REJECT  (401 invalid_token)

== B6. Forged token with alg HS256, HMAC keyed with Hydra's public JWK (algorithm confusion)
  token sha256:9433789c8f86  (497 chars, 3 parts)
  FAIL alg       'HS256' is not on the allow list ['RS256']
  REJECT  (401 invalid_token)

== B7. client_credentials token with a 2 s lifetime, checked a few seconds after it expired, no leeway
  token sha256:338b24eb62f4  (1168 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid 2792e35a is a current key of the configured issuer
  PASS signature verifies with key 2792e35a
  PASS typ       'JWT' accepted in compatibility mode: has client_id, no ID-token-only claims
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains 'https://api.example.com'
  FAIL exp       expired 3s ago (leeway 0s)
  REJECT  (401 invalid_token)

== B8. Token granted only audit.read, calling an endpoint that needs reports.read
  token sha256:1110bd9178ab  (1165 chars, 3 parts)
  PASS alg       RS256 is on the allow list, kid 2792e35a is a current key of the configured issuer
  PASS signature verifies with key 2792e35a
  PASS typ       'JWT' accepted in compatibility mode: has client_id, no ID-token-only claims
  PASS iss       exactly 'http://127.0.0.1:23800'
  PASS aud       contains 'https://api.example.com'
  PASS exp       expires in 3594s (leeway 30s)
  FAIL scope     granted ['audit.read'], missing ['reports.read']
  REJECT  (403 insufficient_scope)

== B9. Token from Mallory's own Hydra: valid signature, right audience, wrong issuer
  token sha256:f605ea901f32  (1168 chars, 3 parts)
  [jwks] JWKS fetched (unknown kid d3e9e717): 2 usable keys from http://127.0.0.1:23800/.well-known/jwks.json
  FAIL kid       'd3e9e717-a887-48ee-b356-76f2da0cbfea' is not one of http://127.0.0.1:23800's signing keys
  REJECT  (401 invalid_token)

######## C. The same rules inside api.example.com, seen over HTTP
    [api] JWKS fetched (start-up): 2 usable keys from http://127.0.0.1:23800/.well-known/jwks.json
    [api] listening on http://127.0.0.1:23805, audience https://api.example.com, issuer http://127.0.0.1:23800

== C1. No Authorization header
  HTTP/1.0 401 Unauthorized
  WWW-Authenticate: Bearer realm="api.example.com"
  body: {"error": "authentication required"}
    [api] GET /reports -> 401 (no bearer token)

== C2. Login 1's access token
  HTTP/1.0 200 OK
  body: {"reports": ["q3-revenue"], "for": "asha"}
    [api] GET /reports -> 200 sub=asha client_id=ff6a7ebb exp_in=3593s

== C3. Token without reports.read
  HTTP/1.0 403 Forbidden
  WWW-Authenticate: Bearer realm="api.example.com", error="insufficient_scope", error_description="scope check failed", scope="reports.read"
  body: {"error": "insufficient_scope"}
    [api] GET /reports -> 403 insufficient_scope (scope: granted ['audit.read'], missing ['reports.read'])

== C4. The 2 s token from B7, now about 5 s past exp: inside the API's 30 s leeway
  HTTP/1.0 200 OK
  body: {"reports": ["q3-revenue"], "for": "a3e0cd72-5aca-4f07-8800-02d44e6b3b41"}
    [api] GET /reports -> 200 sub=a3e0cd72 client_id=a3e0cd72 exp_in=-4s

== C5. Ravi rotates Hydra's access token signing key, a new token is issued
  new kid a7c69551... (Hydra signs with the newest key at once)

== C5 (continued). A token signed with the new key
  HTTP/1.0 200 OK
  body: {"reports": ["q3-revenue"], "for": "abcdddd5-edf4-4574-8b4c-f1e8fb0cc7d9"}
    [api] JWKS fetched (unknown kid a7c69551): 3 usable keys from http://127.0.0.1:23800/.well-known/jwks.json
    [api] GET /reports -> 200 sub=abcdddd5 client_id=abcdddd5 exp_in=3599s

== C6. Mallory's token right after (unknown kid again)
  HTTP/1.0 401 Unauthorized
  WWW-Authenticate: Bearer realm="api.example.com", error="invalid_token", error_description="kid check failed"
  body: {"error": "invalid_token"}
    [api] unknown kid d3e9e717: refetch skipped, last one 0s ago (limit 30s)
    [api] GET /reports -> 401 invalid_token (kid: 'd3e9e717-a887-48ee-b356-76f2da0cbfea' is not one of http://127.0.0.1:23800's signing keys)

== C7. Opaque token (ory_at_...): validated by introspection
  HTTP/1.0 200 OK
  body: {"reports": ["q3-revenue"], "for": "ccdc6353-a83a-4020-b1b6-55f296a58157"}
    [api] GET /reports -> 200 sub=ccdc6353 client_id=ccdc6353 exp_in=3599s
  revoked at Hydra: HTTP 200

== C8. Same opaque token after revocation
  HTTP/1.0 401 Unauthorized
  WWW-Authenticate: Bearer realm="api.example.com", error="invalid_token", error_description="active check failed"
  body: {"error": "invalid_token"}
    [api] GET /reports -> 401 invalid_token (active: introspection says active=false (expired, revoked or unknown))

  Asha's consent revoked at Hydra (all clients): HTTP 204
  introspection of login 1's access token: active=False

== C9. Login 1's JWT access token after the revocation (validated locally)
  HTTP/1.0 200 OK
  body: {"reports": ["q3-revenue"], "for": "asha"}
    [api] GET /reports -> 200 sub=asha client_id=ff6a7ebb exp_in=3590s
```

A second run gave the same results for every case. The values that differ between runs are random or time-dependent: key IDs, client IDs, `jti`, `sid`, `at_hash`, token fingerprints, timestamps, the "expires in" and "ago" seconds (A5 said 5 s instead of 6 s), and the exact `exp_in` figures.

## Reading the output

### Section 0: anyone can read a token

The first block decodes both tokens of login 1 without any key. The ID token's claims are `at_hash`, `aud` (the `web` client's ID, as a one-element array), `auth_time`, `exp`, `iat`, `iss`, `jti`, `nonce` (the one the script sent), `rat`, `sid` and `sub`. There is no `acr` or `amr`, because the login was accepted without them. The access token has `aud: ["https://api.example.com"]`, `client_id`, `scp` (Hydra's list-valued scope claim), `ext`, `nbf` and no `nonce`. Both headers say `typ: JWT`, and the two `kid` values differ: Hydra signs ID tokens with the `hydra.openid.id-token` key set and JWT access tokens with `hydra.jwt.access-token`, and publishes both in one JWKS ([[07 - Hydra JWKS and Key Rotation]]). Signed is not encrypted. Never put anything in a token that its holder must not read.

### Section A: the web app's checks

- **A1** passes every step, in the order of the flowchart, including `at_hash`: the left half of the SHA-256 of login 1's access token, base64url-encoded, equals the claim.
- **A2** is the replay that `nonce` exists for. Mallory has an ID token from an earlier login (stolen from a log, or her own login injected into Asha's browser). Its signature, issuer, audience and times are perfect. Only the nonce check knows that this browser session started a different login (`n-login2-…`), and it rejects the token. A validator that skips the nonce accepts it.
- **A3** is token substitution. The `wiki` app received a perfectly valid ID token for Asha from the same Hydra. If the `wiki` app is malicious or compromised, it can present that token to the `web` app. The audience check is the only thing that stops it: the `aud` is the `wiki` client's ID.
- **A4** pairs login 1's ID token with login 2's access token. Everything about the ID token is valid; `at_hash` proves the access token did not come in the same response. This matters when an app uses the access token to call UserInfo or an API on the user's behalf.
- **A5** shows `max_age`. The app asked for a login no older than 1 second (sending `max_age=1` in the authorization request is how an app asks for fresh authentication before a sensitive action). The token was checked 5 to 6 seconds after the login, so the app must send Asha back to log in again. Hydra puts `auth_time` in every ID token, including ones issued from a remembered login ([[02 - ID Tokens and Their Validation]]).
- **A6** shows that `acr` is only as good as the login app. The `web` app requires `acr=aal2` (a second factor, [[08 - MFA, Passkeys and Step-Up in Kratos]]), and the token has none, because the login app accepted the login without one. Hydra signs whatever `acr` the login app passes; it does not check it.

### Section B: the API's checks

- **B1** is the first surprise. The genuine access token fails strict RFC 9068 validation because Hydra v26.2.0 sets `typ: JWT`, not `at+jwt`. A resource server built on a strict RFC 9068 library rejects every Hydra JWT access token.
- **B2** is the same token in compatibility mode: the `typ: JWT` is accepted because the token has `client_id` and none of the ID-token-only claims, and every other check passes.
- **B3** is why compatibility mode needs the shape check. The ID token from login 1 is signed by the same issuer and has the same `typ`. Here the audience check would also have caught it (its `aud` is the `web` client's ID), but an API that accepted its own client ID as an audience, a common misconfiguration, would be relying on the shape check alone. [[13 - JWT Validation and Attacks]] captured an ID token accepted as an access token by a validator that skipped the audience.
- **B4** keeps the original signature over an edited payload. The signature no longer verifies. This is the check that makes every claim trustworthy; nothing after it would have noticed `sub: ravi`.
- **B5** and **B6** never reach a key. `none` and `HS256` are not on the allow list. The HS256 forgery used the public key's text as the HMAC secret; a validator that took the algorithm from the header and the key from the JWKS would compute the same HMAC as Mallory and accept it.
- **B7** expired two to three seconds before it was checked, with leeway set to 0 for the demonstration.
- **B8** is the only `403`: the token is valid, it just does not grant `reports.read`. RFC 6750 §3.1 distinguishes the two so the client knows whether to get a new token (401) or ask for more scope (403).
- **B9** is Mallory's own Hydra. Same software, a real RS256 signature, the right audience, the right scope. The `kid` is not in the configured issuer's key set; one refetch confirms it, and the token is rejected before its `iss` is even read. If the validator had fetched keys from the URL in the token's `iss`, the signature would have verified, and only the exact issuer comparison would have stood between Mallory and the API.

### Section C: the same rules over HTTP

- **C1** has no credentials, so the API answers `401` with a bare `WWW-Authenticate: Bearer realm="api.example.com"` and no error code, as RFC 6750 §3.1 asks.
- **C2** is the happy path: 200, and the API's log shows the subject, the client and the remaining lifetime.
- **C3** is `403` with `error="insufficient_scope"` and `scope="reports.read"` in the challenge.
- **C4** is a deliberate lesson about leeway: the 2-second token is 3 to 4 seconds past `exp` (`exp_in=-4s`), and the API accepts it, because its leeway is 30 seconds. Leeway extends every token's life by that amount. Keep it small, and do not use very short token lifetimes as a security control without accounting for it.
- **C5** is key rotation. Ravi creates a new key in Hydra's `hydra.jwt.access-token` set with `POST /admin/keys/hydra.jwt.access-token`. Hydra signs the next token with it immediately. The API has never seen this `kid`, refetches the JWKS once (now 3 usable keys: the ID token key and both access token keys), and accepts. No restart, no configuration change.
- **C6** comes less than a second later with Mallory's token, another unknown `kid`. This time the API does not refetch (`refetch skipped, last one 0s ago (limit 30s)`) and rejects. Without the limit, every forged token would cost a request to Hydra.
- **C7** and **C8** use an opaque token (`ory_at_…`). The API cannot validate it locally and asks Hydra's introspection endpoint (RFC 7662), which reports it active with the right audience and scope. After the client revokes it at `/oauth2/revoke`, introspection says `active: false` and the API rejects it at once.
- **C9** is the price of local validation. Ravi revokes all of Asha's consent at Hydra; Hydra's own introspection now says login 1's JWT access token is `active=False`. The API, validating locally, still accepts it, and will until it expires about an hour later (Hydra's default access token lifetime is 1 hour). This is the trade-off [[10 - Tokens vs Sessions]] describes: JWT access tokens buy independence from the issuer at the cost of revocation. Short lifetimes, or introspection for sensitive endpoints, are the answers.

## Expected browser behaviour

This lab has no page of its own; the browser's only role is the authorization redirect, which `run.sh` performs with curl. To watch that part in a real browser:

1. Start Hydra by hand: `${ORY_BIN:-../../bin}/hydra serve all --dev --sqa-opt-out -c hydra.yml`, and create the `web` client with the `curl` command from `run.sh` (copy the `WEB=$(client …)` line and the `client()` function into your shell).
2. Open DevTools (F12), Network tab, "Preserve log" ticked, and browse to the authorization URL that `login` builds (any `state`, `nonce` and `code_challenge`; [[Lab 04 - OAuth Code Flow with PKCE by Hand]] shows how to compute one).
3. You will see Hydra's `/oauth2/auth` answer with a redirect to `http://127.0.0.1:23809/login?login_challenge=…` and the browser show a connection error for that address, because no login app runs on port 23809 in this lab. That is expected. Copy the `login_challenge`, accept it with the `curl -X PUT …/login/accept` command from `login`, and paste the returned `redirect_to` into the address bar; repeat for consent.
4. The last redirect goes to `http://127.0.0.1:23809/cb?code=…&scope=…&state=…`, again a connection error. The code is in the address bar. A confidential client exchanges it server-side; the ID token and access token never reach the browser.

Hydra's cookies for this flow (`ory_hydra_login_csrf_dev_…`, `ory_hydra_consent_csrf_dev_…`, and `ory_hydra_session_dev` once a login is remembered) appear in the Application tab with the `_dev` suffix because of `--dev` ([[03 - Cookies in Depth]]). [[Lab 08 - Hydra Authorization Code with PKCE]] replaces the admin calls with a real login and consent page.

## How to verify success

- [ ] `./run.sh` output matches the captured output apart from random values and timings: A1, B2, C2, C4, C5, C7 and C9 accept, every other case rejects at the same check.
- [ ] B1 fails at `typ` and B2 passes, and you can explain why compatibility mode is safe only with the shape check.
- [ ] C5 shows exactly one `JWKS fetched (unknown kid …)` line and C6 shows `refetch skipped`.
- [ ] C9 is accepted although introspection said `active=False` just before, and you can explain why.
- [ ] You can say, for each of A2, A3, A4, B3 and B9, which single check stopped it and what would happen without that check.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `needs PyJWT with cryptography` | The script's Python has no PyJWT | Create the virtual environment from the prerequisites and `export PYTHON=~/.venvs/iam-lab06/bin/python` |
| `ValueError: discovery says issuer 'http://127.0.0.1:23800', configured 'http://127.0.0.1:23800/'` | The configured issuer differs from Hydra's `urls.self.issuer` (often a trailing slash) | Copy the issuer string exactly from `/.well-known/openid-configuration` |
| `KeyError: 'login_challenge'` inside `login` | Hydra redirected to the callback with an error instead of to the login page, typically because the request asked for a scope or audience the client is not registered for | Print the redirect URL; read `error` and `error_description`; fix the client's `scope` or `audience` |
| Every access token fails at `typ` | Strict RFC 9068 mode against Hydra v26.2.0 | Use compatibility mode (`--allow-typ-jwt`, or `allow_typ_jwt=True`) with its shape check |
| `opaque token and no introspection endpoint configured` | The client's `access_token_strategy` is `opaque` (Hydra's default), so tokens start with `ory_at_` | Set `access_token_strategy: jwt` on the client or `strategies.access_token: jwt` globally, or configure introspection |
| A token valid in Hydra fails at `kid` right after a key rotation | The validator refetched less than 30 seconds earlier | Wait, or lower `refetch_interval`; in production, rotate keys ahead of use as [[07 - Hydra JWKS and Key Rotation]] describes |
| `exp` failures on one machine only | Clock skew | Run NTP on every server; keep leeway at seconds, not minutes |
| `bind: address already in use` from Hydra or `api.py` | A previous run is still alive | `pkill -f 'hydra serve all --dev --sqa-opt-out -c (hydra|mallory).yml'; pkill -f api.py` |

## Cleanup

`run.sh` stops both Hydras and the API and deletes its temporary directory on exit; Hydra used in-memory storage, so nothing persists. Remove the virtual environment with `rm -rf ~/.venvs/iam-lab06` when you are done with the Python labs.

## Extension exercises

1. **Make Hydra explicit.** Hydra v26.2.0 offers no setting for `typ: at+jwt`. Write a 20-line check that runs at API start-up, fetches one access token with client credentials, and refuses to start in strict mode if its `typ` is not `at+jwt`, so a future Hydra change is noticed.
2. **Cache introspection.** Add a cache to `introspect` keyed on the SHA-256 of the token, valid for the smaller of 30 seconds and the token's remaining lifetime. Measure C7 with and without it, and write down what a 30-second cache means for revocation.
3. **ES256.** Create an `ES256` key in Hydra's `hydra.jwt.access-token` set (`{"alg":"ES256","use":"sig"}`), issue a token, and watch the API reject it at `alg` (`ES256` is not on the allow list, which is checked before any key lookup; `_fetch_keys` would have filtered the key out as well). Then add `ES256` to the allow list and repeat.
4. **Refreshed ID tokens.** Use the `web` client's refresh token to get a new ID token, and validate it with `validate_id_token`. Decide what the nonce rule should be for refreshed tokens (Hydra keeps the original `nonce`, [[14 - Access, ID and Refresh Tokens]]) and add a `refresh=True` mode.
5. **Go port.** Rewrite `validate_access_token` in Go with `github.com/go-jose/go-jose/v4` and the standard library, and run the same B cases against it. Compare which checks the library did and which you had to write.
6. **Middleware.** Turn `api.py`'s check into a decorator `@requires("reports.read")` and add a second endpoint that needs `reports.write`, then confirm C2's token gets 403 there.

## Key takeaways

- A JWT validator is a sequence of decisions. The library verifies a signature with the key and algorithm you give it; choosing them, and checking every claim, is your code.
- The issuer is configuration. Keys come from that issuer's JWKS and nowhere else, the algorithm comes from your allow list and the key's own `alg`, never from the token header alone.
- ID tokens and access tokens have different audiences and different checks. An RP checks `aud` against its `client_id`, plus `nonce`, `max_age`, `acr` and `at_hash` against what it stored for the login. An API checks `aud` against its own identifier, plus `typ` and scope.
- Hydra v26.2.0 access tokens are `typ: JWT`. Strict RFC 9068 rejects them; a compatibility mode must compensate with a shape check.
- Cache keys, refetch on an unknown `kid`, and rate-limit the refetch.
- 401 `invalid_token` means "get a new token"; 403 `insufficient_scope` means "this token can never do that".
- A locally validated JWT survives revocation until it expires. Introspection reflects revocation immediately, at the cost of a call per request.

## Common misconceptions

- **"The library validated it, so it is valid."** PyJWT checked the signature and whatever claims it was told about. The nonce, `at_hash`, `max_age`, `acr`, audience policy and scope were all this lab's code (A2, A4, A5, A6, B8).
- **"A valid signature from our provider means the token is for us."** A3 and B3 were signed by the right Hydra and still had to be refused.
- **"`typ` is decoration."** It is the explicit type that RFC 8725 §3.11 and RFC 9068 §4 rely on to keep ID tokens out of APIs; Hydra not setting it is why B3 needs the shape check.
- **"Revoking consent logs the user out of every API."** Introspection-backed APIs, yes (C8). Locally validating APIs, no (C9).
- **"Short-lived tokens expire when `exp` says."** Every validator's leeway extends that (C4).
- **"Refetching the JWKS on every unknown `kid` is harmless."** It makes forged tokens cost a network call each; rate-limit it (C6).

## Self-check questions

1. Why does `Issuer.__init__` compare the discovery document's `issuer` with the configured one, and what does a trailing slash do?
2. In B6, Mallory's HMAC used only public information. Which two separate checks in `tokenlib.py` would each have stopped it?
3. A2 and A3 both pass the signature, issuer and expiry checks. Which check stops each, and what does each attack achieve without it?
4. Why can't the API simply reject every token whose `typ` is `JWT`, and what does compatibility mode check instead?
5. C5 and C6 both have an unknown `kid`. Why does one succeed and the other fail, and what would happen if C6 arrived 31 seconds later?
6. In C9, Hydra says the token is inactive but the API accepts it. Name two designs that would have rejected it, and the cost of each.

> [!success]- Answers
> 1. Discovery §4.3 requires the two to be identical, and the token's `iss` must then match the same string exactly. A configured `http://127.0.0.1:23800/` would fail at start-up (with this library) or reject every token at the `iss` check (with libraries that do not compare discovery), because string comparison is exact.
> 2. The allow list (`HS256` is not in `("RS256",)`) and the key-algorithm binding (`_fetch_keys` keeps only keys whose JWK `alg` is on the list, and `verify_signature` compares the key's `algorithm_name` with the header). Either alone is enough.
> 3. A2 is stopped by `nonce`: without it, an ID token from another login (Mallory's own, injected into Asha's browser, or one stolen from a log) logs the browser in as that token's user. A3 is stopped by `aud`: without it, any app Asha ever signed in to with the same provider can sign in to this app as Asha.
> 4. Because every Hydra v26.2.0 access token has `typ: JWT` (B1), so the API would reject everything. Compatibility mode accepts `JWT` only if the token has `client_id` and none of `nonce`, `at_hash`, `auth_time`, `c_hash`, which Hydra's ID tokens always have and its access tokens never do.
> 5. C5's key exists at Hydra, so the first refetch finds it. C6's key exists only at Mallory's Hydra, and the refetch was skipped because one had happened under 30 seconds earlier. Arriving 31 seconds later it would trigger a refetch, which would not find the key either, so it would still be rejected; the limit only bounds the cost.
> 6. Introspecting every request (always current, one call to Hydra per request, plus Hydra's admin API exposed to the API's network) or short access token lifetimes with refresh (revocation takes effect within the lifetime plus leeway, more token traffic). A hybrid introspects only for sensitive endpoints.

## Exercises

1. Add a case A7: login 1's access token presented to `validate.py id`. Predict which check fails before running it.
2. Change `api.py` to accept tokens whose `aud` is the `web` client's ID as well as `https://api.example.com`. Rerun B3 against the API and explain why the shape check now carries the whole burden.
3. Set the leeway to 0 in `api.py` and rerun C4. Then argue for a value between 0 and 300 seconds for a homelab and for a bank.
4. Write the three log fields you would add to `api.py` to investigate a suspected stolen token during an incident, without ever logging the token itself (hint: the fingerprint in `validate.py`).

## What changed in your mental model?

Before: validating a token means calling a library's `decode` with a key. After: validation is a short, ordered list of decisions that you own. Which issuer you trust is configuration; which keys are that issuer's comes from its JWKS; which algorithm is acceptable comes from your allow list and the key itself; and only then do claims mean anything. ID tokens answer "who logged in, to my app, in the attempt I started", access tokens answer "may this caller do this here", and each has checks the other does not. Even a perfect validator inherits the token's lifetime: revocation reaches a locally validating API only when the token expires.

## Can you explain this to a teammate?

A teammate says: "Our API just calls `jwt.decode(token, key, algorithms=header['alg'])` with the key from the URL in the token's `iss`, and checks `exp`. Hydra signs the tokens, so we are fine." In two minutes, using B6, B9, A3 and C9 from the output, explain what Mallory can do today and the four changes you would make.

## Red-team this design

> An internal API validates JWTs with a popular library. It reads the issuer from the token and accepts any issuer ending in `.example.com`, fetching keys from `<iss>/.well-known/jwks.json` on every request. It accepts the algorithm named in the header. It checks `exp` with 10 minutes of leeway and ignores `aud` "because all our tokens come from our own Hydra". Hydra issues 24-hour JWT access tokens. The web app logs users in with the same Hydra and stores the ID token in `localStorage`, sending it to the API when the access token has expired.

What can go wrong?

> [!success]- Discussion
> - **Issuer from the token, suffix match:** anyone who controls any host under `example.com` (a forgotten subdomain, a user-content host) runs their own issuer and signs tokens the API trusts. Configure one exact issuer string.
> - **Keys fetched per request from a token-chosen URL:** server-side request forgery and a free amplifier, plus the issuer problem above. Fetch from the configured issuer's `jwks_uri`, cache, and rate-limit refetches.
> - **Algorithm from the header:** `none` and HMAC-with-the-public-key forgeries. Fix the allow list and bind each key to its `alg`.
> - **No audience check:** every token Hydra issues to any client works here, including tokens issued to third-party apps. Require `https://api.example.com` in `aud`.
> - **ID token as a fallback credential:** ID tokens are for the RP, not for APIs; with no `aud` and no `typ` checks the API cannot tell them apart. Refuse them (shape check) and use refresh tokens instead.
> - **ID token in `localStorage`:** any XSS reads it ([[07 - XSS, Clickjacking and CSP]]). Keep tokens server-side ([[06 - Threat Model - Backend for Frontend]]).
> - **24-hour access tokens plus 10 minutes of leeway:** a leaked token works for a day and revocation is invisible to the API (C9). Use minutes, refresh tokens, and introspection for sensitive operations.

## Common interview and system-design question

*"Your company has one authorization server and 40 microservices. How should each service validate access tokens?"* A strong answer starts with the shared configuration (one exact issuer, one allow list, each service's own audience string), then describes key handling (JWKS from the issuer's metadata, cached, refetched once on an unknown `kid` with a rate limit, rotation by publishing the new key before signing with it), the check order (algorithm and key before signature, signature before claims, then `typ`, `iss`, `aud`, `exp` with small leeway, then scope), and errors (RFC 6750 401 versus 403). It then addresses revocation: JWTs validated locally cannot be revoked before expiry, so lifetimes are short and sensitive services introspect or check a deny list. Strong candidates mention that ID tokens must never be accepted by APIs, how explicit typing (`at+jwt`) helps, that a shared library avoids 40 slightly different validators, and what Hydra specifically does (`typ: JWT`, `scp`, two key sets).

## What to build next

Do [[Lab 07 - Kratos End to End]], which moves from tokens to sessions: Kratos issues no JWTs to your app by default, and the lab shows what replaces them. Then [[Lab 08 - Hydra Authorization Code with PKCE]] runs the flow that produced this lab's tokens with a real login page, a real browser and PKCE enforced. [[Lab 11 - Protecting an API with Oathkeeper]] moves these checks to the edge; compare Oathkeeper's `jwt` authenticator with `tokenlib.py` check by check ([[13 - JWT Validation and Attacks]] already found that it never checks `typ` and checks `iss` and `aud` only when configured).

**Next:** [[Lab 07 - Kratos End to End]]
