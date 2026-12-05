#iam-ory #web-security #hydra

# API keys and service credentials

> [!abstract] What you will learn
> - What an API key really is (a long-lived bearer secret for a program, not a person), and why that makes its design matter more than its length.
> - How to design API keys properly: identifiable prefixes, a checksum, a key ID and verifier split, hashing at rest, scopes, expiry and rotation with overlap.
> - How secret scanners (GitHub secret scanning, push protection, the partner program) find leaked keys, and what your key format must look like for them to work.
> - When to stop using API keys and use OAuth client credentials instead, and when to go further to private-key authentication with no shared secret at all.
> - How Hydra stores and checks client secrets and private-key assertions, tested live, and where Ory Talos (alpha) fits.

## The problem

So far this module has been about people in browsers. Programs need credentials too: a nightly reports job calling an API, a CI pipeline deploying, a partner's server pulling data. The simplest answer is an **API key**: a random string the program sends with every request, usually in a header such as `Authorization: Bearer …` or `X-API-Key: …`.

An API key is a bearer credential ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) with the worst properties of all of them: it is long-lived (often until someone remembers to delete it), it is copied into configuration files, environment variables, CI settings and chat messages, and it usually authenticates a program with broad access and no second factor. OWASP's API Security Top 10 is direct about what keys are not: "OAuth is not authentication, and neither are API keys", and "API keys should not be used for user authentication. They should only be used for API clients authentication" ([OWASP API2:2023 Broken Authentication](https://owasp.org/API-Security/editions/2023/en/0xa2-broken-authentication/)).

Because keys leak, the design question is not only "how do I check a key" but "how do I make a leaked key easy to find, cheap to reject, harmless to store and painless to replace".

## Anatomy of a well-designed API key

GitHub explained the design of its token formats in 2021 ([Behind GitHub's new authentication token formats](https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/), updated May 2023), and the ideas have become the common pattern:

**An identifiable prefix.** GitHub uses "specific 3 letter prefixes to represent each token, starting with a company signifier, gh, and the first letter of the token type": `ghp` for personal access tokens, `gho` for OAuth access tokens, `ghu` and `ghs` for user-to-server and server-to-server tokens, `ghr` for refresh tokens. A separator `_` follows because "An underscore is not a Base64 character which helps ensure that our tokens cannot be accidentally duplicated by randomly generated strings like SHAs", and it makes a double-click select the whole token. GitHub expected the prefix alone to bring the secret-scanning false-positive rate down to 0.5%.

**A checksum.** "A checksum virtually eliminates false positives for secret scanning offline. We can check the token input matches the checksum and eliminate fake tokens without having to hit our database." GitHub uses "A 32 bit checksum in the last 6 digits of each token", a CRC32 (a standard cyclic redundancy check) encoded in Base62. A checksum is not a security control: anyone can compute it. It lets scanners and your own API reject typos, truncations and look-alike strings without a database query.

**Enough entropy.** GitHub's OAuth tokens moved from 40 hex characters (160 bits) to 30 Base62 characters (178 bits) of randomness. OWASP's floor for a plain session identifier is 64 bits, but for a token or verifier whose hash is stored it asks for "a CSPRNG with at least 128 bits of entropy; prefer 160 bits or more, following OAuth's guidance for generated credentials" (a CSPRNG is a cryptographically secure pseudo-random number generator; section "Server-Side Session Token Storage", [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)).

**A key ID and a verifier, with only a hash stored.** The same OWASP section describes "an identifier and secret verifier split": the server stores "the public lookup identifier and the full SHA-256 hash of the verifier", looks up by identifier, hashes the presented verifier, and compares "using a constant-time comparison". It adds: "A fast hash is sufficient for these random verifiers; password hashing algorithms are unnecessary." Slow password hashes (bcrypt, Argon2) exist to protect *low-entropy* human passwords against guessing; a 190-bit random secret cannot be guessed, so SHA-256 is enough and keeps every request fast. The key ID is safe to log and to show in a dashboard ("key `mXohaTsY`, created 29 November"), so the full key never needs to be shown again after creation.

**Scopes and expiry**, so a key can do only what its program needs, and stops working on a known date.

**Rotation with overlap**: issue the new key, let both work for a grace period while the program is redeployed, then expire the old one. Without overlap, rotation means an outage, and teams that fear outages stop rotating.

## Seeing it: an API key service

The Go program below issues keys in the format `exk_` + 8-character key ID + 32-character Base62 secret + 6-character Base62 CRC32 checksum, stores only the key ID, the owner, the SHA-256 verifier, scopes and expiry, and then:

1. issues a key and shows what is stored;
2. authenticates a correct key, a key without the needed scope, a key with one changed character, a key with the real key ID but a guessed secret (and a recomputed, valid checksum), and a string that is not a key;
3. rotates with a 7-day overlap, checking both keys on day 0 and day 8 (using a simulated clock);
4. scans a small repository checkout for leaked keys, validating checksums to drop look-alikes;
5. revokes the leaked key.

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"hash/crc32"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	prefix   = "exk_"
	alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	idLen    = 8
	secLen   = 32
)

var keyPattern = regexp.MustCompile(`\bexk_[0-9A-Za-z]{46}\b`)

type record struct {
	owner    string
	verifier string
	scopes   []string
	expires  time.Time
	revoked  bool
}

type store struct {
	records map[string]*record
	now     time.Time
}

func random(n int) string {
	b := make([]byte, n)
	for i := range b {
		x, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		b[i] = alphabet[x.Int64()]
	}
	return string(b)
}

func base62(v uint32, width int) string {
	out := make([]byte, width)
	for i := width - 1; i >= 0; i-- {
		out[i] = alphabet[v%62]
		v /= 62
	}
	return string(out)
}

func checksum(body string) string { return base62(crc32.ChecksumIEEE([]byte(body)), 6) }

func verifier(secret string) string {
	h := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(h[:])
}

func (s *store) issue(owner string, scopes []string, ttl time.Duration) string {
	id, secret := random(idLen), random(secLen)
	body := prefix + id + secret
	s.records[id] = &record{owner: owner, verifier: verifier(secret), scopes: scopes, expires: s.now.Add(ttl)}
	return body + checksum(body)
}

func parse(key string) (id, secret string, err error) {
	if !strings.HasPrefix(key, prefix) || len(key) != len(prefix)+idLen+secLen+6 {
		return "", "", fmt.Errorf("not an exk_ key")
	}
	body, sum := key[:len(key)-6], key[len(key)-6:]
	if checksum(body) != sum {
		return "", "", fmt.Errorf("checksum mismatch (rejected without a database lookup)")
	}
	return body[len(prefix) : len(prefix)+idLen], body[len(prefix)+idLen:], nil
}

func (s *store) authenticate(key, scope string) string {
	id, secret, err := parse(key)
	if err != nil {
		return "401 " + err.Error()
	}
	r, ok := s.records[id]
	if !ok {
		return "401 unknown key id " + id
	}
	if subtle.ConstantTimeCompare([]byte(verifier(secret)), []byte(r.verifier)) != 1 {
		return "401 wrong secret for key id " + id
	}
	if r.revoked {
		return "401 key " + id + " revoked"
	}
	if !s.now.Before(r.expires) {
		return "401 key " + id + " expired"
	}
	if !slices.Contains(r.scopes, scope) {
		return "403 key " + id + " lacks scope " + scope
	}
	return "200 " + r.owner + " via key " + id
}

func scan(root string) {
	filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		f, _ := os.Open(path)
		defer f.Close()
		sc := bufio.NewScanner(f)
		for n := 1; sc.Scan(); n++ {
			for _, m := range keyPattern.FindAllString(sc.Text(), -1) {
				verdict := "LEAKED KEY (valid checksum) -> revoke key id " + m[4:12]
				if _, _, err := parse(m); err != nil {
					verdict = "ignored: " + err.Error()
				}
				fmt.Printf("  %s:%d  %s...  %s\n", filepath.Base(path), n, m[:16], verdict)
			}
		}
		return nil
	})
}

func main() {
	s := &store{records: map[string]*record{}, now: time.Date(2026, 11, 29, 9, 0, 0, 0, time.UTC)}

	fmt.Println("== 1. Issue a key for the reports job (scope reports:read, 90 days)")
	k1 := s.issue("reports-job", []string{"reports:read"}, 90*24*time.Hour)
	fmt.Printf("  shown once to the caller: %s (%d chars)\n", k1[:16]+"…"+k1[len(k1)-6:], len(k1))
	fmt.Printf("  layout: prefix %q + key id %q + 32-char secret + checksum %q\n", k1[:4], k1[4:12], k1[len(k1)-6:])
	for id, r := range s.records {
		fmt.Printf("  stored: id=%s owner=%s verifier=sha256:%s… scopes=%v expires=%s\n", id, r.owner, r.verifier[:16], r.scopes, r.expires.Format("2006-01-02"))
	}

	fmt.Println("\n== 2. Authenticate requests")
	tampered := k1[:20] + string(alphabet[(strings.IndexByte(alphabet, k1[20])+1)%62]) + k1[21:]
	forged := k1[:len(k1)-6]
	forged = forged[:12] + random(secLen)
	forged += checksum(forged)
	for _, c := range []struct{ label, key, scope string }{
		{"correct key, reports:read", k1, "reports:read"},
		{"correct key, reports:write", k1, "reports:write"},
		{"one character changed", tampered, "reports:read"},
		{"real key id, guessed secret, valid checksum", forged, "reports:read"},
		{"not a key at all", "Bearer hunter2", "reports:read"},
	} {
		fmt.Printf("  %-44s -> %s\n", c.label, s.authenticate(c.key, c.scope))
	}

	fmt.Println("\n== 3. Rotate with overlap: new key now, old key valid for 7 more days")
	k2 := s.issue("reports-job", []string{"reports:read"}, 90*24*time.Hour)
	id1, _, _ := parse(k1)
	s.records[id1].expires = s.now.Add(7 * 24 * time.Hour)
	for _, day := range []int{0, 8} {
		s.now = time.Date(2026, 11, 29+day, 9, 0, 0, 0, time.UTC)
		fmt.Printf("  day %d  old key -> %s\n", day, s.authenticate(k1, "reports:read"))
		fmt.Printf("  day %d  new key -> %s\n", day, s.authenticate(k2, "reports:read"))
	}

	fmt.Println("\n== 4. Secret scanning a repository checkout")
	os.MkdirAll("repo", 0o755)
	os.WriteFile("repo/deploy.env", []byte("REPORTS_API_KEY="+k2+"\n"), 0o644)
	os.WriteFile("repo/README.md", []byte("Example: exk_"+strings.Repeat("A", 46)+"\nCommit "+verifier("x")[:40]+" fixed the build\n"), 0o644)
	scan("repo")

	fmt.Println("\n== 5. Revoke the leaked key")
	id2, _, _ := parse(k2)
	s.records[id2].revoked = true
	fmt.Printf("  leaked key -> %s\n", s.authenticate(k2, "reports:read"))
}
```

> [!warning] Toy code
> Keys live in a map, the clock is simulated, and there is no audit log or rate limiting. The design (prefix, checksum, ID and verifier split, SHA-256 at rest, constant-time comparison, scopes, expiry, overlap) is the part to reuse.

Output (Go 1.27.4, captured 2026-11-29; two runs produced identical output apart from the random key values):

```text
== 1. Issue a key for the reports job (scope reports:read, 90 days)
  shown once to the caller: exk_HqYSguIQJQ26…31Yy03 (50 chars)
  layout: prefix "exk_" + key id "HqYSguIQ" + 32-char secret + checksum "31Yy03"
  stored: id=HqYSguIQ owner=reports-job verifier=sha256:34b402860c838b1a… scopes=[reports:read] expires=2027-02-27

== 2. Authenticate requests
  correct key, reports:read                    -> 200 reports-job via key HqYSguIQ
  correct key, reports:write                   -> 403 key HqYSguIQ lacks scope reports:write
  one character changed                        -> 401 checksum mismatch (rejected without a database lookup)
  real key id, guessed secret, valid checksum  -> 401 wrong secret for key id HqYSguIQ
  not a key at all                             -> 401 not an exk_ key

== 3. Rotate with overlap: new key now, old key valid for 7 more days
  day 0  old key -> 200 reports-job via key HqYSguIQ
  day 0  new key -> 200 reports-job via key mXohaTsY
  day 8  old key -> 401 key HqYSguIQ expired
  day 8  new key -> 200 reports-job via key mXohaTsY

== 4. Secret scanning a repository checkout
  README.md:1  exk_AAAAAAAAAAAA...  ignored: checksum mismatch (rejected without a database lookup)
  deploy.env:1  exk_mXohaTsYyYwv...  LEAKED KEY (valid checksum) -> revoke key id mXohaTsY

== 5. Revoke the leaked key
  leaked key -> 401 key mXohaTsY revoked
```

### Reading the output

- **Part 1:** the full 50-character key is shown once. The store holds only the key ID and a SHA-256 verifier, so a leaked database backup gives an attacker nothing to call the API with.
- **Part 2:** the checksum rejected the one-character change *before* any lookup. The forged key had a valid checksum (anyone can compute one) and the real key ID, and was still rejected, because its secret's hash did not match. The scope check returned 403, distinct from the 401 for bad credentials.
- **Part 3:** on day 0 both keys worked, so the job could be redeployed without an outage; on day 8 the old key had expired.
- **Part 4:** the scanner found the real key in `deploy.env` and ignored the `exk_AAAA…` example in the README because its checksum was wrong. The 40-character hex string in the README was never even a candidate, because it lacks the prefix. That is the whole point of prefix plus checksum: precise detection with almost no false positives.
- **Part 5:** revocation takes effect immediately, because every request checks the store.

## Secret scanning and leak response

Keys will end up in repositories. The ecosystem now catches many of them automatically:

- **Secret scanning.** GitHub scans repositories for known secret formats. "GitHub partners with a large variety of service providers to validate detected secrets. When a partner secret is detected, we notify the provider so they can take action, such as revoking the credential" ([About secret scanning](https://docs.github.com/en/code-security/concepts/secret-security/secret-scanning)). Its advice on an alert: "rotate the affected credential immediately … While you can also remove secrets from your Git history, this is time-intensive and often unnecessary if you've already revoked the credential."
- **Push protection** "blocks pushes that contain secrets before they reach your repository" ([About push protection](https://docs.github.com/en/code-security/concepts/secret-security/push-protection)).
- **The partner program.** If you issue keys, you can register your format: GitHub asks for "A regular expression which finds the secret type", recommending "A uniquely defined prefix", "High entropy random strings" and "A 32-bit checksum", and "the URL of the endpoint that receives messages from GitHub". Matches found in public sources are sent to that endpoint, signed: "You can retrieve the GitHub secret scanning public key from https://api.github.com/meta/public_keys/secret_scanning and validate the message using the ECDSA-NIST-P256V1-SHA256 algorithm" ([Secret scanning partner program](https://docs.github.com/en/code-security/tutorials/secret-scanning-partner-program)). Verify that signature before revoking anything, or anyone can make you revoke your customers' keys.
- **Reporting someone else's leaked token.** GitHub's credential revocation API lets anyone submit exposed GitHub tokens: it "is intended to revoke credentials the caller does not own and may have found exposed on GitHub.com or elsewhere", accepting `ghp_`, `github_pat_`, `gho_`, `ghu_` and `ghr_` tokens, limited to "60 unauthenticated requests per hour and a max of 1000 tokens per API request" ([Revoke a list of credentials](https://docs.github.com/en/rest/credentials/revoke)).

> [!question] Verify against current documentation
> Secret scanning coverage, push protection defaults, the partner program's requirements and the revocation API's limits are product features that change. Check GitHub's current documentation before designing around them.

The response plan for a leaked key is always: revoke (or expire) first, investigate usage by key ID second, clean history last if at all.

## Beyond API keys: OAuth client credentials

An API key is a credential your API invented. The OAuth alternative is the **client credentials grant**: the program authenticates to the authorization server as an OAuth client and receives a short-lived access token for the API ([[05 - Client Credentials, Refresh Tokens and Other Grants]], [[06 - Client Credentials]]). The long-lived secret is only ever sent to one place, the token endpoint; APIs see access tokens that expire in an hour, carry scopes and audience, and can be introspected or revoked centrally ([[10 - Tokens vs Sessions]]).

The client still has to authenticate, and there are two families:

- **A shared secret** (`client_secret_basic` or `client_secret_post`): an API key by another name, sent only to the token endpoint, stored hashed by the authorization server.
- **Private-key authentication** (`private_key_jwt`, where the credential is a signed JSON Web Token, JWT): OpenID Connect Core defines it as "Clients that have registered a public key sign a JWT using that key" ([OIDC Core §9](https://openid.net/specs/openid-connect-core-1_0.html#ClientAuthentication)). The client keeps a private key; the authorization server stores only the public key. Each request carries a fresh, short-lived, single-use signed assertion. There is no shared secret to leak from the server or to paste into a config file, only a private key that can live in a hardware module or a secrets manager. Workload identity takes this further by removing the stored private key too ([[01 - Machine Identity Basics]], [[Lab 18 - Workload Identity]]).

## How it looks in Ory

**Kratos does not issue API keys.** Its only `api_key` setting configures how Kratos itself authenticates to outbound HTTP services such as an email delivery API (`request/auth.go`, `embedx/config.schema.json` in v26.2.0). Kratos session tokens are for users of native apps, not for services.

**Hydra provides OAuth client credentials.** From the v26.2.0 source:

- Client secrets are hashed at rest with `oauth2.hashers.algorithm`, "One of the values: pbkdf2, bcrypt", default `pbkdf2` (PBKDF2, a deliberately slow, salted key-derivation function) with 25000 iterations (`bcrypt` cost default 10). The schema warns: "This value can not be changed once set as all existing OAuth 2.0 Clients will not be able to sign in any more."
- When you do not supply a secret, Hydra generates one of 26 characters from a 66-character alphabet (`x.GenerateSecret(26)` in `client/handler.go`, `x/secret.go`), about 157 bits.
- An operator-supplied secret must be at least 6 characters (`client/validator.go`). Six characters is far below any reasonable strength for a machine secret, so never choose secrets by hand: let Hydra generate them, or use `private_key_jwt`.
- Client authentication supports `client_secret_basic`, `client_secret_post`, `private_key_jwt` and `none`. `client_secret_jwt` (an assertion signed with HMAC, a keyed hash over the shared secret) is not supported: fosite rejects it with "This authorization server does not support client authentication method 'client_secret_jwt'" (`fosite/client_authentication.go`).
- For `private_key_jwt`, fosite requires a `jti` and rejects reuse ("Claim 'jti' from 'client_assertion' MUST only be used once"), requires the `aud` to match the token endpoint, and requires the assertion's `alg` to equal the client's `token_endpoint_auth_signing_alg`.

The script below runs Hydra with a SQLite database so the stored secret can be inspected, then tests secret clients, the minimum secret length and a `private_key_jwt` client. A small Go tool generates the client's ES256 key pair and signs assertions.

`hydra.yml`:

```yaml
dsn: sqlite://./hydra.sqlite?_fk=true
serve:
  public:
    port: 9573
    host: 127.0.0.1
  admin:
    port: 9574
    host: 127.0.0.1
urls:
  self:
    issuer: http://127.0.0.1:9573/
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

`assert/main.go` (Go 1.27.4, `github.com/go-jose/go-jose/v4` v4.1.3):

```go
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/go-jose/go-jose/v4"
)

func main() {
	switch os.Args[1] {
	case "keygen":
		k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		der, _ := x509.MarshalECPrivateKey(k)
		os.WriteFile("client-key.pem", pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), 0o600)
		jwk := jose.JSONWebKey{Key: &k.PublicKey, KeyID: "reports-job-1", Algorithm: "ES256", Use: "sig"}
		out, _ := json.Marshal(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{jwk}})
		fmt.Println(string(out))
	case "sign":
		clientID, aud := os.Args[2], os.Args[3]
		b, _ := os.ReadFile("client-key.pem")
		blk, _ := pem.Decode(b)
		k, err := x509.ParseECPrivateKey(blk.Bytes)
		if err != nil {
			log.Fatal(err)
		}
		signer, _ := jose.NewSigner(jose.SigningKey{Algorithm: jose.ES256, Key: jose.JSONWebKey{Key: k, KeyID: "reports-job-1"}}, nil)
		jti := make([]byte, 12)
		rand.Read(jti)
		now := time.Now()
		claims, _ := json.Marshal(map[string]any{"iss": clientID, "sub": clientID, "aud": aud,
			"jti": fmt.Sprintf("%x", jti), "iat": now.Unix(), "exp": now.Add(time.Minute).Unix()})
		obj, _ := signer.Sign(claims)
		s, _ := obj.CompactSerialize()
		fmt.Println(s)
	}
}
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../../bin}/hydra PUB=http://127.0.0.1:9573 ADM=http://127.0.0.1:9574
rm -f hydra.sqlite client-key.pem
(cd assert && GOPROXY=off go build -o assert .) || exit 1
$HYDRA migrate sql up -e --yes -c hydra.yml > hydra.log 2>&1
$HYDRA serve all --dev -c hydra.yml >> hydra.log 2>&1 &
HPID=$!
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
mk() { curl -s -o resp.json -w '%{http_code}' -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d "$1"; }

echo "== 1. Client with a Hydra-generated secret (client_secret_basic)"
mk '{"client_name":"reports-job","grant_types":["client_credentials"],"scope":"reports.read"}' >/dev/null
ID=$(j 'd["client_id"]' < resp.json); SECRET=$(j 'd["client_secret"]' < resp.json)
echo "secret returned once at creation: ${SECRET:0:4}… (${#SECRET} chars)"
echo "GET /admin/clients/{id} afterwards includes client_secret: $(curl -s $ADM/admin/clients/$ID | j '"client_secret" in d and bool(d["client_secret"])')"
echo "stored in hydra_client.client_secret: $(python3 -c 'import sqlite3,sys; print(sqlite3.connect("hydra.sqlite").execute("select client_secret from hydra_client where id=?", (sys.argv[1],)).fetchone()[0][:48])' "$ID")…"
echo "token with the secret: $(curl -s -u "$ID:$SECRET" -d grant_type=client_credentials -d scope=reports.read $PUB/oauth2/token | j '"access_token" in d')"
echo "token with a wrong secret: $(curl -s -u "$ID:wrong-secret" -d grant_type=client_credentials $PUB/oauth2/token | j 'd.get("error")')"

echo
echo "== 2. Operator-chosen secrets: how short may they be?"
for s in abc12 abc123; do
  printf 'client_secret %-7s -> HTTP %s\n' "\"$s\"" "$(mk "{\"grant_types\":[\"client_credentials\"],\"client_secret\":\"$s\"}")"
done

echo
echo "== 3. private_key_jwt: the client proves possession of a private key, no shared secret"
JWKS=$(cd assert && ./assert keygen); mv assert/client-key.pem .
mk "{\"client_name\":\"reports-job-keyed\",\"grant_types\":[\"client_credentials\"],\"scope\":\"reports.read\",\"token_endpoint_auth_method\":\"private_key_jwt\",\"token_endpoint_auth_signing_alg\":\"ES256\",\"jwks\":$JWKS}" >/dev/null
KID=$(j 'd["client_id"]' < resp.json); KSECRET=$(j 'd.get("client_secret","")' < resp.json)
echo "client_secret returned anyway: ${KSECRET:0:4}… (${#KSECRET} chars)"
echo "using that secret with client_secret_basic: $(curl -s -u "$KID:$KSECRET" -d grant_type=client_credentials $PUB/oauth2/token | j 'd.get("error","access_token issued")')"
A=$(./assert/assert sign "$KID" "$PUB/oauth2/token")
tok() { curl -s -d grant_type=client_credentials -d scope=reports.read \
  --data-urlencode client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer --data-urlencode "client_assertion=$1" $PUB/oauth2/token; }
echo "fresh assertion:          $(tok "$A" | j '"access_token issued" if "access_token" in d else d["error"]+": "+d.get("error_description","")[:90]')"
echo "same assertion replayed:  $(tok "$A" | j '"access_token issued" if "access_token" in d else d["error"]+": "+d.get("error_description","")[:110]')"
A2=$(./assert/assert sign "$KID" "https://api.example.com/")
echo "assertion for wrong aud:  $(tok "$A2" | j '"access_token issued" if "access_token" in d else d["error"]')"
kill $HPID; wait $HPID 2>/dev/null; rm -f resp.json
echo
echo "== Reasons Hydra logged for the rejections (not sent to the client)"
grep -o "reason:[^]]*status:" hydra.log | sed 's/^reason://; s/ status:$//' | grep . | sort -u | cut -c1-200
```

Output (Hydra v26.2.0 built from source with SQLite support, captured 2026-11-29; two runs produced identical output apart from the random secret and hash values):

```text
== 1. Client with a Hydra-generated secret (client_secret_basic)
secret returned once at creation: ILM2… (26 chars)
GET /admin/clients/{id} afterwards includes client_secret: False
stored in hydra_client.client_secret: $pbkdf2-sha256$i=25000,l=32$HdbdQZ5zTWs55eQEwrJf…
token with the secret: True
token with a wrong secret: invalid_client

== 2. Operator-chosen secrets: how short may they be?
client_secret "abc12" -> HTTP 400
client_secret "abc123" -> HTTP 201

== 3. private_key_jwt: the client proves possession of a private key, no shared secret
client_secret returned anyway: i1TO… (26 chars)
using that secret with client_secret_basic: invalid_client
fresh assertion:          access_token issued
same assertion replayed:  jti_known: The jti was already used. Claim 'jti' from 'client_assertion' MUST only be used once.
assertion for wrong aud:  invalid_client

== Reasons Hydra logged for the rejections (not sent to the client)
Claim 'audience' from 'client_assertion' must match the authorization server's token endpoint 'http://127.0.0.1:9573/oauth2/token'.
Claim 'jti' from 'client_assertion' MUST only be used once.
Field client_secret must contain a secret that is at least 6 characters long.
The OAuth 2.0 Client supports client authentication method 'private_key_jwt', but method 'client_secret_basic' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' val
```

### Reading the output

- **Part 1:** the 26-character secret was returned once; reading the client afterwards does not return it; the database holds `$pbkdf2-sha256$i=25000,l=32$…`, a salted PBKDF2 hash. The token endpoint accepted the right secret and returned `invalid_client` for a wrong one.
- **Part 2:** a 5-character secret was refused and a 6-character one (`abc123`) accepted.
- **Part 3:** registering a `private_key_jwt` client still produced a generated `client_secret` in the response, but that secret could not be used: Hydra refused `client_secret_basic` for a client whose method is `private_key_jwt`, as the logged reason shows. A fresh signed assertion got a token; replaying the same assertion failed with `jti_known`; an assertion addressed to the wrong audience failed. The detailed reasons appear only in Hydra's log, not in the response to the client, which is the right default.

> [!question] Verify against current documentation
> Hydra returning an unused `client_secret` for `private_key_jwt` clients is the v26.2.0 behaviour observed here. Discard that value; do not store it as if it were a credential.

> [!info] RFC 10070 changes the assertion audience (November 2026)
> [RFC 10070](https://www.rfc-editor.org/rfc/rfc10070) updates RFC 7521, 7522, 7523 and 9126. For a client authentication JWT it says the `aud` claim "MUST use the issuer identifier [RFC8414] of the authorization server as its sole value", and the token endpoint URL must not be used. Hydra v26.2.0 does the opposite: it requires `aud` to contain the token endpoint URL (`audienceMatchesTokenURLs` in `fosite/client_authentication.go`) and rejects an issuer-only `aud` with `invalid_client`. Until Hydra changes, clients talking to Hydra must keep the token endpoint URL in `aud`; libraries that follow RFC 10070 strictly will not work against it. See [[08 - Specification and RFC Index]].

### Ory Talos (alpha)

Ory Talos is Ory's API key management service. Its documentation describes it as handling "the full lifecycle of API credentials: issuing keys, verifying them, deriving short-lived tokens (JWT and macaroon), and revoking access". The admin API (`/v2alpha1/admin/*`) "has no built-in authentication, so put it behind a network boundary or an authenticating proxy", while the public self-revocation endpoint is "safe to expose publicly". The open-source edition "runs on a single node with a SQLite backend"; multi-tenancy, other databases, caching and rate limiting are commercial ([Ory Talos documentation](https://www.ory.com/docs/talos), last updated 27 November 2026). This chapter's demo was not run against Talos.

> [!question] Verify against current documentation
> Talos's API is versioned `v2alpha1`. Expect breaking changes before a stable release, and check the documentation for the version you evaluate.

## In the homelab

Today each homelab tool, such as Grafana and Airflow, manages its own logins and any API tokens itself. A practical path:

- For scripts calling homelab APIs, register Hydra `client_credentials` clients with generated secrets (or `private_key_jwt` keys kept in the cluster's secrets store), and have APIs accept Hydra access tokens through the gateway ([[Lab 11 - Protecting an API with Oathkeeper]]).
- Where a tool insists on its own API keys, record each key's ID, owner, scopes and expiry in one place, and rotate with overlap.
- Enable GitHub secret scanning and push protection on the homelab's infrastructure repository; the threat model is in [[13 - Threat Model - API Keys and Service Accounts]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| A leaked key keeps working for months | No expiry, no rotation, nobody owns it |
| Database backup leak becomes an API breach | Keys stored in plaintext instead of as verifier hashes |
| Secret scanners miss your keys or flood you with false alerts | Random hex or Base64 keys without a prefix or checksum |
| Rotation causes an outage | No overlap period; old key cut off before the program was redeployed |
| A key for one integration can delete everything | No scopes; one admin key shared by many programs |
| `invalid_client` from Hydra with a correct secret | The client's `token_endpoint_auth_method` differs from the method used (basic versus post versus `private_key_jwt`) |
| `jti_known` from Hydra | The client reused an assertion; generate a fresh `jti` per request |
| Keys appear in logs | Full keys logged instead of key IDs |

## Debugging

- **Log the key ID, never the key.** Every request log line should carry the key ID and owner.
- **Check the format first**: prefix, length, checksum. Most "invalid key" tickets are truncated or mis-pasted keys.
- **For Hydra `invalid_client`**, read the `reason` in Hydra's log: it names the mismatch (method, audience, algorithm, replay).
- **Decode the assertion** with the tools from [[11 - JWT Anatomy]] and check `iss`, `sub`, `aud`, `jti` and `exp`.
- **Search your repositories** for your own prefix regularly, not only when an alert arrives.

## When to use what

| Situation | Credential |
|---|---|
| Public developer API with many third-party callers | Prefixed, checksummed, hashed, scoped, expiring API keys, registered with secret scanning programmes |
| Your own services calling your own APIs | OAuth client credentials (short-lived access tokens) |
| High-value service-to-service calls | `private_key_jwt`, mutual TLS (mTLS) or workload identity; no shared secrets ([[04 - mTLS and SPIFFE]]) |
| CI pipelines | Workload identity federation instead of stored keys ([[03 - CI and CD Workload Identity Federation]]) |
| A person using a CLI | User login (device flow, or a loopback redirect with PKCE, Proof Key for Code Exchange), not a shared API key |

## Key takeaways

- An API key is a long-lived bearer secret for a program. Design for leaks: easy to detect, cheap to reject, harmless to store, painless to rotate.
- Use an identifiable prefix with `_`, a CRC32 checksum, at least 128 (preferably 160+) bits of randomness, and a key ID with a SHA-256 verifier stored instead of the key.
- Compare verifiers in constant time, scope keys narrowly, set expiry, and rotate with overlap.
- Secret scanning, push protection and the partner programme catch leaked keys only if your format is precise; verify partner alert signatures.
- Prefer OAuth client credentials for your own services, and `private_key_jwt` or workload identity over shared secrets.
- Hydra hashes client secrets with PBKDF2 by default, generates 26-character secrets, accepts operator secrets of only 6 characters, supports `private_key_jwt` with single-use `jti`, and does not support `client_secret_jwt`. Kratos does not issue API keys; Ory Talos (alpha) does.

## Common misconceptions

- **"API keys need bcrypt like passwords."** High-entropy random keys need only a fast hash; slow hashes protect low-entropy secrets.
- **"The checksum makes keys harder to forge."** Anyone can compute it. It filters typos and false positives, nothing more.
- **"An API key identifies a user."** It identifies a client program; OWASP says keys should not be used for user authentication.
- **"Removing the key from Git history fixes a leak."** Revoking it does. History cleaning is optional afterwards.
- **"Client credentials are just API keys with extra steps."** The secret goes only to the token endpoint, and APIs see short-lived, scoped, revocable tokens; with `private_key_jwt` there is no shared secret at all.

## Self-check questions

1. Why does GitHub separate its prefix with `_`, and what does the checksum let a scanner do?
2. In the demo, the forged key had a valid checksum and the real key ID. Why was it rejected, and what was stored that made this possible?
3. Why is SHA-256 acceptable for storing API key verifiers when it is unacceptable for passwords?
4. What does rotation with overlap protect against, and what did the demo show on day 8?
5. What are the three things fosite checks in a `private_key_jwt` assertion that the demo exercised?
6. What did Hydra do with the `client_secret` it generated for a `private_key_jwt` client?

> [!success]- Answers
> 1. `_` is not a Base64 character, so random strings such as SHAs cannot accidentally look like tokens, and it lets a double-click select the whole token. The 32-bit checksum lets a scanner discard candidates whose checksum does not match, offline, without asking the issuer, which nearly eliminates false positives.
> 2. The server hashed the presented secret with SHA-256 and compared it in constant time with the stored verifier for that key ID; they did not match. Only the key ID and the verifier hash were stored, never the key.
> 3. A verifier with about 190 bits of randomness cannot be guessed, even at billions of hashes per second, so a slow hash adds nothing. Passwords are low-entropy and guessable, so their hashes must be slow and salted.
> 4. It prevents an outage during rotation: the program can be redeployed with the new key while the old one still works. On day 8 the old key returned `expired` and the new key still worked.
> 5. A `jti` that has not been used before (the replay failed with `jti_known`), an `aud` matching the token endpoint (the wrong audience failed), and a valid signature with the client's registered key and algorithm (the fresh assertion succeeded).
> 6. It returned one in the registration response, but refused to accept it at the token endpoint because the client's method is `private_key_jwt`. The value is useless and should be discarded.

## Exercises

1. Add per-key rate limiting and a "last used" timestamp to the demo, and print a report of keys unused for 30 days.
2. Make the scanner also check whether each leaked key ID exists in the store and is still active, and print "already revoked" where appropriate.
3. Rerun the Hydra script with `oauth2.hashers.algorithm: bcrypt` and compare the stored hash format.
4. In [[Lab 11 - Protecting an API with Oathkeeper]], protect a small API with Hydra access tokens obtained by a `private_key_jwt` client instead of an API key.

## What changed in your mental model?

Before: an API key is a long random string, checked by comparing with the one in the database. After: an API key is a product with a lifecycle. Its format exists for leak detection, its storage for breach resistance, its scopes and expiry for blast radius, and its rotation overlap for operability. And for your own services, the better answer is often not a key at all, but OAuth client credentials with short-lived tokens, ideally authenticated with a private key instead of a shared secret.

## Can you explain this to a teammate?

A teammate proposes `uuid4()` keys stored in a `keys` table and compared with `==`. Using parts 1, 2 and 4 of the demo output, explain in two minutes what to change and why.

## Red-team this design

> A SaaS issues API keys as 32 hex characters, stored in plaintext so support can read them out to customers. Each customer gets one key with full account access and no expiry. Keys are passed as a query parameter (`?api_key=…`). Request logs record full URLs. Internal services call each other with a shared "service key" set in an environment variable on every pod. The team plans to use Hydra client credentials with operator-chosen secrets such as `svc-prod-1`.

What can go wrong?

> [!success]- Discussion
> - **Hex keys without prefix or checksum:** secret scanners cannot reliably find them; leaks go unnoticed.
> - **Plaintext storage and support access:** a database or support-tool compromise exposes every customer's working key. Store verifier hashes and show keys only once.
> - **One full-access, non-expiring key per customer:** any leak is total and permanent. Add scopes, multiple keys per customer, expiry and rotation with overlap.
> - **Keys in query strings and full-URL logs:** keys end up in logs, proxies, browser history and `Referer` headers ([[01 - HTTP for Identity Engineers]]). Use a header and log key IDs.
> - **A shared service key on every pod:** one compromised pod exposes every service, and rotation means redeploying everything at once. Use per-service client credentials or workload identity.
> - **Hand-chosen Hydra secrets:** Hydra accepts secrets as short as 6 characters; `svc-prod-1` is guessable. Let Hydra generate secrets, or use `private_key_jwt`.

## Common interview and system-design question

*"Design API key authentication for a public API."* A strong answer covers the key format (prefix, separator, high-entropy secret, checksum), storage (key ID plus SHA-256 verifier, constant-time comparison, shown once), authorisation (scopes, per-key limits), lifecycle (expiry, rotation with overlap, revocation, last-used tracking), leak response (secret-scanning partner programme with signature verification, revocation first) and transport (headers, never query strings; key IDs in logs). Strong candidates add that for first-party and high-value machine access, OAuth client credentials with `private_key_jwt`, mTLS or workload identity beat static keys.

## What to build next

Do exercise 4, then move on to Module 03. The next module starts with what single sign-on really means, where everything in this module (cookies, sessions, redirects, tokens) comes together across applications.

**Next:** [[01 - What SSO Really Means]]
