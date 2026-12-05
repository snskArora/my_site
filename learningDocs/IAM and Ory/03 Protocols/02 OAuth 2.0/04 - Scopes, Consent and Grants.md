#iam-ory #protocols #hydra

# Scopes, consent and grants

> [!abstract] What you will learn
> - What a scope is in OAuth 2.0 (a string the authorization server defines), and why a scope is a ceiling on what a client may do for a user, not a permission the user has.
> - The four layers that decide what a token can do: what the client is registered for, what it requests, what the user grants, and what the API itself allows that user.
> - How consent works: what a consent screen must show, partial consent, remembered consent, `prompt=consent` and `prompt=none`, and why a public client with a custom-scheme redirect is asked every time.
> - Incremental authorization: asking for more access later, and what an authorization server does with the earlier grant.
> - What a grant is as stored state, how to list and revoke it, and what revocation does to tokens, all captured from Ory Hydra v26.2.0.
> - Scope design: naming, granularity, Hydra's wildcard matching, and when scopes are the wrong tool.

## The problem

In [[03 - Authorization Code Flow with PKCE]] Asha approved `photos.read` for PrintShop. That approval is the whole point of OAuth: a user deciding what a client may do on her behalf. But several questions were skipped:

- Who decides which scopes exist, and what they mean?
- Can PrintShop ask for anything it likes?
- Can Asha approve part of a request?
- Does she have to approve again every time PrintShop starts a flow?
- If PrintShop later needs more, what happens to the old approval?
- How does Asha take an approval back, and what happens to tokens already issued?

These are the *grant* questions. Getting them right decides whether OAuth delivers least privilege, or becomes a rubber stamp that hands every client everything.

## What a scope is

RFC 6749 §3.3 defines scope minimally: "The value of the scope parameter is expressed as a list of space-delimited, case-sensitive strings. The strings are defined by the authorization server. If the value contains multiple space-delimited strings, their order does not matter, and each string adds an additional access range to the requested scope" ([RFC 6749 §3.3](https://www.rfc-editor.org/rfc/rfc6749#section-3.3)).

So a scope is an opaque string. `photos.read`, `https://www.googleapis.com/auth/drive.readonly` and `repo` are all scopes; OAuth assigns them no meaning. The authorization server and the resource servers agree on what each one allows. OpenID Connect defines a few standard ones (`openid`, `profile`, `email`, `address`, `phone`, `offline_access`; [[04 - UserInfo, Claims and Scopes]]), and everything else is yours to design.

Two more rules from §3.3 matter in practice:

- "The authorization server MAY fully or partially ignore the scope requested by the client, based on the authorization server policy or the resource owner's instructions. If the issued access token scope is different from the one requested by the client, the authorization server MUST include the "scope" response parameter to inform the client of the actual scope granted." A client must read the `scope` in the token response, not assume it got what it asked for.
- "If the client omits the scope parameter when requesting authorization, the authorization server MUST either process the request using a pre-defined default value or fail the request indicating an invalid scope."

### A scope is a ceiling, not a permission

A token with `photos.delete` does not mean the holder may delete any photo. It means the client may delete photos *that the user could delete anyway*. The resource server must still check the user's own permissions:

```mermaid
flowchart LR
    A["Client registration: scopes the client may ever request"] --> B["Authorization request: scopes the client asks for now"]
    B --> C["Consent: scopes the user (or policy) grants"]
    C --> D["Token: granted scope"]
    D --> E["API: token scope AND the user's own permissions on this resource"]
```

The effective access is the **intersection**: registered ∩ requested ∩ granted ∩ what the user is allowed to do. Ravi the admin and Asha the ordinary user can both grant `photos.delete` to the same client; with Ravi's token the client can delete other people's photos, because Ravi can, and with Asha's it cannot. That user-level decision belongs to your authorization model ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]], Ory Keto in Module 04), not to OAuth.

RFC 9700 states the goal: "The privileges associated with an access token SHOULD be restricted to the minimum required for the particular application or use case. This prevents clients from exceeding the privileges authorized by the resource owner. It also prevents users from exceeding their privileges authorized by the respective security policy" ([RFC 9700 §2.3](https://www.rfc-editor.org/rfc/rfc9700#section-2.3)). The same section recommends restricting tokens to particular resource servers too (audience, [[03 - Resource Indicators and Audience]]) and, for finer detail than scopes can express, `authorization_details` from Rich Authorization Requests ([[02 - PAR, JAR and RAR]]).

## Consent

Consent is the moment the resource owner approves the request. RFC 6749 §10.2 describes what the authorization server owes the user: it "SHOULD enforce explicit resource owner authentication and provide the resource owner with information about the client and the requested authorization scope and lifetime. It is up to the resource owner to review the information in the context of the current client and to authorize or deny the request" ([RFC 6749 §10.2](https://www.rfc-editor.org/rfc/rfc6749#section-10.2)).

A good consent screen therefore shows:

| Element | Why |
|---|---|
| The client's name, and ideally a verified domain | So the user knows *who* is asking. Names and logos are self-asserted at registration ([[02 - Roles, Clients and Client Authentication]]) and are the raw material of consent phishing |
| Each scope in plain language | "Read your photos", not `photos.read` |
| What is new compared with the last approval | So incremental requests are noticeable |
| Whether access continues while the user is away | Refresh tokens (`offline_access`) turn a one-time approval into long-term access ([[05 - Refresh Tokens and Rotation]]) |
| A way to untick scopes, and a clear "Deny" | Partial consent and refusal |
| Where to revoke later | Users should be able to undo it |

**Consent phishing** is the attack that targets this screen: Mallory registers a client with a convincing name ("Acme Document Viewer"), sends Asha a link to a real authorization request, and Asha approves broad scopes on the genuine login page. No password is stolen, MFA does not help, and the resulting refresh token survives password changes. Defences: restricting who can register clients, reviewing client names and domains, keeping powerful scopes away from third parties, and showing users their grants.

**First-party clients** (your own apps) often skip the consent screen, since the user is not delegating to a third party. That is reasonable when the client is authenticated and its identity is certain. Hydra models it as the client field `skip_consent`.

### Remembered consent

Asking every time is safe but tiresome, so authorization servers remember grants. RFC 6749 §10.2 limits this: "The authorization server SHOULD NOT process repeated authorization requests automatically (without active resource owner interaction) without authenticating the client or relying on other measures to ensure that the repeated request comes from the original client and not an impersonator." For public clients, the redirect URI is the only "other measure", and a custom-scheme redirect (`com.example.printshop:/callback`) proves little, because another app can claim it.

### `prompt`

OpenID Connect adds the `prompt` parameter to control interaction ([OpenID Connect Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)). Two values concern consent:

- `prompt=consent`: "The Authorization Server SHOULD prompt the End-User for consent before returning information to the Client. If it cannot obtain consent, it MUST return an error, typically consent_required."
- `prompt=none`: "The Authorization Server MUST NOT display any authentication or consent user interface pages. An error is returned if an End-User is not already authenticated or the Client does not have pre-configured consent for the requested Claims". It is used for silent checks.

### Incremental authorization

Ask for the minimum first and more when the user reaches the feature that needs it: `photos.read` at sign-up, `albums.holiday-2026.read` when Asha opens the album importer. There is no IETF standard for incremental authorization; it is a behaviour of the authorization server. The questions to ask of yours are whether a new request is compared with the previous grant, whether the user sees only the new scopes or all of them, and whether the new token carries the union or only what was just requested. The demo answers them for Hydra.

## Grants as state

Once approved, a **grant** is stored state at the authorization server: this subject, this client, these scopes, granted at this time, remembered or not. Tokens are derived from it. That gives users and administrators one thing to revoke: delete the grant, and every token issued from it should stop working. RFC 7009 describes the same idea from the token side, where revoking a token "will invalidate the actual token and, if applicable, other tokens based on the same authorization grant" ([RFC 7009 §1](https://www.rfc-editor.org/rfc/rfc7009#section-1)).

## Seeing it: scopes and consent in Hydra

The demo uses Hydra v26.2.0 with the shared login-and-consent app. Its consent form lists the requested scopes as checkboxes and a "Remember this decision" box, so the script can untick scopes (`CONSENT="photos.read"`) and tick remember (`REMEMBER=on`), exactly as Asha would. The cookie jar persists across steps, so Asha's login session is remembered after step 2. Three clients:

- `printshop`, confidential, registered for `photos.read photos.write albums.*`.
- `backupbox`, confidential, registered for `photos.read`, never authorized by Asha.
- `printshop-mobile`, public, with the custom-scheme redirect `com.example.printshop:/oauth/callback`.

`step` prints the browser hops (paths and status only) and `lastlog` shows what the login-consent app received from Hydra and decided. The main part of `run.sh` (start-up lines omitted; the whole script is in `demos/03-protocols/02-04-scopes-consent/`):

```bash
client() { curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d "$1" > /dev/null; }
client '{"client_id":"printshop","client_name":"PrintShop","client_secret":"printshop-demo-secret","grant_types":["authorization_code"],"response_types":["code"],"scope":"photos.read photos.write albums.*","redirect_uris":["'$WEBCB'"]}'
client '{"client_id":"backupbox","client_name":"BackupBox","client_secret":"backupbox-demo-secret","grant_types":["authorization_code"],"response_types":["code"],"scope":"photos.read","redirect_uris":["'$WEBCB'"]}'
client '{"client_id":"printshop-mobile","client_name":"PrintShop Mobile","token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"],"scope":"photos.read","redirect_uris":["'$APPCB'"]}'

authorize() { # client scope [extra params]  -> final redirect; uses CB
  local st; st=$(python3 -c 'import secrets;print(secrets.token_urlsafe(12))'); read -r VER CH < <(pkce_pair)
  browse "$PUB/oauth2/auth?response_type=code&client_id=$1&redirect_uri=$(printf %s "$CB" | jq -sRr @uri)&scope=$(printf %s "$2" | jq -sRr @uri)&state=$st&code_challenge=$CH&code_challenge_method=S256${3:-}"
}
redeem() { # client final-redirect -> token response
  curl -s -u "$1:$1-demo-secret" -d grant_type=authorization_code --data-urlencode "code=$(param "$2" code)" \
    --data-urlencode "redirect_uri=$CB" --data-urlencode "code_verifier=$VER" $PUB/oauth2/token
}
active() { curl -s -d token=$1 $ADM/admin/oauth2/introspect | json 'd["active"]'; }
lastlog() { tail -n "$1" loginconsent.log | sed 's/^/    log: /'; }
step() { # same args as authorize; prints the hops, sets F to the final redirect
  VERBOSE=1 authorize "$@" > final.txt 2> hops.txt; F=$(cat final.txt)
  sed -E 's/ Location:.*//; s/\?[^ ]*//; s/^  /   /' hops.txt
}
echo "Hydra $($HYDRA version | sed -n 's/^Version: *//p'); PrintShop may request: photos.read photos.write albums.*"
CB=$WEBCB

echo; echo "== 1. PrintShop asks for a scope it was never registered for (contacts.read)"
F=$(authorize printshop "photos.read contacts.read")
echo "callback: error=$(param "$F" error)  ...$(param "$F" error_description | sed 's/.*malformed\. //')"

echo; echo "== 2. First request: photos.read photos.write. Asha unticks photos.write and ticks 'remember'"
CONSENT="photos.read" REMEMBER=on step printshop "photos.read photos.write"; lastlog 4
echo "callback scope=$(param "$F" scope)"
T2=$(redeem printshop "$F"); AT2=$(echo "$T2" | json 'd["access_token"]')
echo "token response scope: $(echo "$T2" | json 'd["scope"]')"

echo; echo "== 3. A week later PrintShop asks for photos.read again"
step printshop "photos.read"; lastlog 2

echo; echo "== 4. PrintShop asks again for photos.write (which Asha refused) plus albums.holiday-2026.read"
CONSENT="photos.read photos.write albums.holiday-2026.read" REMEMBER=on step printshop "photos.read photos.write albums.holiday-2026.read"; lastlog 2
AT4=$(redeem printshop "$F" | json 'd["access_token"]')
echo "token scope: $(curl -s -d token=$AT4 $ADM/admin/oauth2/introspect | json 'd["scope"]')"

echo; echo "== 4b. The registered pattern albums.* also lets PrintShop request the literal string albums.*"
step printshop "albums.*" > /dev/null; echo "   token scope: $(redeem printshop "$F" | json 'd.get("scope", d.get("error"))')"

echo; echo "== 5. prompt=consent forces the consent screen; prompt=none forbids any screen"
step printshop "photos.read" "&prompt=consent"; lastlog 1
F=$(authorize backupbox "photos.read" "&prompt=none")
echo "   BackupBox with prompt=none: error=$(param "$F" error)  ...$(param "$F" error_description | sed 's/.*\. //')"

echo; echo "== 6. The consent sessions Hydra lists for asha (GET /admin/oauth2/auth/sessions/consent?subject=asha)"
curl -s "$ADM/admin/oauth2/auth/sessions/consent?subject=asha" | json '"\n".join("   %-10s granted=%-55s remember=%s remember_for=%ss" % (c["consent_request"]["client"]["client_id"], " ".join(c["grant_scope"]), c["remember"], c["remember_for"]) for c in sorted(d, key=lambda c: (not c["remember"], -len(c["grant_scope"]), " ".join(c["grant_scope"]))))'

echo; echo "== 7. Asha revokes PrintShop in her account settings (DELETE ...sessions/consent?subject=asha&client=printshop)"
curl -s -o /dev/null -w '   HTTP %{http_code}\n' -X DELETE "$ADM/admin/oauth2/auth/sessions/consent?subject=asha&client=printshop"
echo "   token from step 2 active: $(active $AT2), token from step 4 active: $(active $AT4)"
step printshop "photos.read"; lastlog 1

echo; echo "== 8. A public mobile client with a custom-scheme redirect: remembered consent is not reused"
CB=$APPCB CBMATCH=com.example.printshop:
REMEMBER=on step printshop-mobile "photos.read"; lastlog 1
step printshop-mobile "photos.read"; lastlog 1
```

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29; a second run produced identical output):

```text
Hydra v26.2.0; PrintShop may request: photos.read photos.write albums.*

== 1. PrintShop asks for a scope it was never registered for (contacts.read)
callback: error=invalid_scope  ...The OAuth 2.0 Client is not allowed to request scope 'contacts.read'.

== 2. First request: photos.read photos.write. Asha unticks photos.write and ticks 'remember'
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/login  -> 200 login form
   POST http://127.0.0.1:20233/login (username=asha, remember=on)  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/consent  -> 200 consent form
   POST http://127.0.0.1:20233/consent (scope=photos.read, remember=on)  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 303
    log: [login-consent] GET /login client=PrintShop requested_scope=[photos.read photos.write] skip=false -> show login form
    log: [login-consent] PUT /admin/oauth2/auth/requests/login/accept subject=asha remember=true
    log: [login-consent] GET /consent client=PrintShop subject=asha requested_scope=[photos.read photos.write] requested_audience=[] skip=false
    log: [login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=true
callback scope=photos.read
token response scope: photos.read

== 3. A week later PrintShop asks for photos.read again
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/login  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/consent  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 303
    log: [login-consent] GET /consent client=PrintShop subject=asha requested_scope=[photos.read] requested_audience=[] skip=true
    log: [login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false

== 4. PrintShop asks again for photos.write (which Asha refused) plus albums.holiday-2026.read
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/login  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/consent  -> 200 consent form
   POST http://127.0.0.1:20233/consent (scope=photos.read photos.write albums.holiday-2026.read, remember=on)  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 303
    log: [login-consent] GET /consent client=PrintShop subject=asha requested_scope=[photos.read photos.write albums.holiday-2026.read] requested_audience=[] skip=false
    log: [login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read photos.write albums.holiday-2026.read" remember=true
token scope: photos.read photos.write albums.holiday-2026.read

== 4b. The registered pattern albums.* also lets PrintShop request the literal string albums.*
   token scope: albums.*

== 5. prompt=consent forces the consent screen; prompt=none forbids any screen
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/login  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/consent  -> 200 consent form
   POST http://127.0.0.1:20233/consent (scope=all requested)  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 303
    log: [login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false
   BackupBox with prompt=none: error=consent_required  ...Prompt 'none' was requested, but no previous consent was found.

== 6. The consent sessions Hydra lists for asha (GET /admin/oauth2/auth/sessions/consent?subject=asha)
   printshop  granted=photos.read photos.write albums.holiday-2026.read       remember=True remember_for=3600s
   printshop  granted=photos.read                                             remember=True remember_for=3600s
   printshop  granted=albums.*                                                remember=False remember_for=0s
   printshop  granted=photos.read                                             remember=False remember_for=0s

== 7. Asha revokes PrintShop in her account settings (DELETE ...sessions/consent?subject=asha&client=printshop)
   HTTP 204
   token from step 2 active: False, token from step 4 active: False
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/login  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/consent  -> 200 consent form
   POST http://127.0.0.1:20233/consent (scope=all requested)  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 303
    log: [login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false

== 8. A public mobile client with a custom-scheme redirect: remembered consent is not reused
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/login  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/consent  -> 200 consent form
   POST http://127.0.0.1:20233/consent (scope=all requested, remember=on)  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 303
    log: [login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=true
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/login  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 302
   GET  http://127.0.0.1:20233/consent  -> 200 consent form
   POST http://127.0.0.1:20233/consent (scope=all requested)  -> 303
   GET  http://127.0.0.1:20231/oauth2/auth  -> 303
    log: [login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false
```

### Reading the output

**Step 1, registration is the first ceiling.** `contacts.read` is not in PrintShop's registration, so Hydra refused the whole request with `invalid_scope` before Asha even saw a login page.

**Step 2, partial consent.** PrintShop asked for `photos.read photos.write`; the login-consent log shows Hydra passed both to the consent app (`requested_scope=[photos.read photos.write]`). Asha unticked `photos.write`, so the app accepted with `grant_scope="photos.read"` and `remember=true`. The callback and the token response both say `scope=photos.read`. RFC 6749 §3.3 requires the `scope` parameter in the token response exactly in this case; a client that ignored it would assume it can write.

**Step 3, remembered login and consent.** No form appears in the hops: the login step answered `303` straight away because Asha's login was remembered, and Hydra told the consent app `skip=true` because the remembered grant from step 2 covers `photos.read`. Note that the consent app still had to call `accept`: in Hydra, `skip` is advice to the consent app, which must still accept (and could still decide to show a screen). The app logged `remember=false` for this acceptance, because skipping does not need to create a new remembered grant.

**Step 4, incremental authorization.** PrintShop asked for `photos.write` again plus `albums.holiday-2026.read`. Hydra compared the request with the *most recent remembered grant* (`photos.read`), found scopes it does not cover, and sent the consent app `skip=false` with the **full** requested list, not just the new scopes. Asha approved all three; the new token carries all three. Two Hydra details explain this:
- The skip check takes the newest remembered consent only (`FindGrantedAndRememberedConsentRequest` in `persistence/sql/persister_consent.go` orders by `requested_at DESC LIMIT 1`) and checks that every requested scope is covered (`matchScopes` in `consent/helper.go`). Earlier grants are not merged.
- `albums.holiday-2026.read` was allowed because PrintShop is registered for `albums.*`. Hydra's default scope matching is `wildcard` (`strategies.scope` in `.schema/config.schema.json`, implemented by `WildcardScopeStrategy` in `fosite/scope_strategy.go`), where `*` matches one or more segments, so `albums.*` covers any scope beginning with `albums.`.

**Step 4b, a wildcard surprise.** With the same registration, PrintShop requested the literal scope string `albums.*`, Asha approved it, and the token carries `albums.*`. To the token it is just a string, but if any resource server interprets `*` in token scopes as "everything under albums", a client registered for a pattern has granted itself the pattern. Either never interpret wildcards in token scopes at the API, or switch Hydra to `strategies.scope: exact` and list scopes explicitly.

**Step 5, `prompt`.** With `prompt=consent`, Hydra showed the consent form even though a remembered grant covered `photos.read`. With `prompt=none`, BackupBox, which Asha never authorized, got `consent_required` and no screen was shown (`forwardConsentRequest` in `consent/strategy_default.go`: "Prompt 'none' was requested, but no previous consent was found.").

**Step 6, the stored grants.** The admin API lists every consent session Hydra keeps for Asha: two remembered ones (step 2's `photos.read` and step 4's three scopes) and two that were granted but not remembered (step 4b and step 5). The skipped acceptance from step 3 is not listed (`FindSubjectsGrantedConsentRequests` filters `consent_skip = FALSE`). Each remembered grant expires after `remember_for` seconds (3600 here; `0` means no expiry).

**Step 7, revocation.** Deleting PrintShop's consent sessions returned `204`, and the access tokens from steps 2 and 4 immediately introspected as inactive: Hydra deletes the access and refresh tokens that belong to the revoked consents (`revokeConsentSession` in `persistence/sql/persister_consent.go`). The next authorization request skipped login (Asha's login session is separate from her grants) but showed the consent form again.

**Step 8, public clients with custom schemes.** PrintShop Mobile is public and uses `com.example.printshop:/oauth/callback`. Asha ticked "remember", yet the next request showed the consent form again. Hydra only considers remembered consent for a public client if its redirect URI is `https` or a localhost `http` address (`requestConsent` in `consent/strategy_default.go`, which quotes RFC 6749 §10.2 in a comment). A custom scheme cannot prove which app receives the response, so a remembered grant could be harvested by an impersonating app.

## How it looks in Ory

| Concept | Hydra v26.2.0 |
|---|---|
| Scopes a client may request | Client `scope` field (space-separated); default `offline_access offline openid` if empty |
| Scope matching | `strategies.scope`: `wildcard` (default) or `exact` |
| Consent screen | Your consent app at `urls.consent`, reading `GET /admin/oauth2/auth/requests/consent` (`requested_scope`, `requested_access_token_audience`, `client`, `subject`, `skip`) |
| Partial consent | Accept with `grant_scope` set to the subset the user approved |
| Remembered consent | Accept with `remember: true` and `remember_for` seconds (`0` = forever) |
| Skip hint | `skip: true` when the newest remembered grant covers all requested scopes; your app must still call accept |
| First-party clients | Client field `skip_consent: true` (your consent app decides to honour it, as the demo app does; dynamic registration cannot set it) |
| Refusal | `PUT /admin/oauth2/auth/requests/consent/reject` with `error: access_denied`; the client gets `error=access_denied` at its redirect URI |
| List grants | `GET /admin/oauth2/auth/sessions/consent?subject=…` |
| Revoke | `DELETE /admin/oauth2/auth/sessions/consent?subject=…&client=…` (or `&all=true`, or `consent_request_id=…`); deletes the grant's access and refresh tokens |
| Audience | `audience` request parameter, checked against the client's `audience` list, granted through `grant_access_token_audience` ([[03 - Resource Indicators and Audience]]) |
| Extra claims | `session.access_token` and `session.id_token` in the consent accept body ([[14 - Access, ID and Refresh Tokens]]) |

> [!warning] Trap
> Hydra's default `wildcard` scope strategy means a client registered with `albums.*` may request any scope that starts with `albums.`, including the literal `albums.*` (step 4b). If you did not design your scopes as a hierarchy, set `strategies.scope: exact`.

> [!info] Standard versus implementation
> RFC 6749 defines scope strings and says the server may grant fewer than requested. Remembering consent, `skip`, the newest-grant-only rule, wildcard matching and revoking tokens with the grant are Hydra's choices. Another authorization server may merge earlier grants or keep tokens alive after a grant is revoked.

## In the homelab

The capstone's OAuth clients are few, so its scopes can stay small and explicit: a Grafana login needs `openid profile email` and no refresh tokens; machine clients get one scope per API action they need. The capstone's consent app is Kratos-based ([[09 - Hydra and Kratos Together]]), and since every client is first-party, `skip_consent` is a reasonable choice there. Whether to show consent anyway, for example for a CLI that asks for long-lived access, is one of the design decisions raised when the capstone is written.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `error=invalid_scope` "not allowed to request scope" before any login page | The scope is not in the client's registered `scope` (or does not match under the scope strategy) |
| Client code fails with 403 on a feature that worked for the developer | User granted fewer scopes than requested; the client ignored the `scope` in the token response |
| Users are asked to consent every single time | Consent app accepts with `remember: false`; or a public client with a custom-scheme redirect (by design) |
| Users are never asked, even for new scopes | Consent app ignores `requested_scope` and auto-accepts, or `skip_consent` is set on a third-party client |
| After adding a feature, consent shows *all* scopes again, not only the new one | Hydra sends the full requested list; the consent app can diff against `GET /admin/oauth2/auth/sessions/consent` to highlight what is new |
| `error=consent_required` | `prompt=none` with no covering remembered grant |
| Revoked app still works | The API validates JWT access tokens locally ([[10 - Tokens vs Sessions]]); or the app holds a different client's tokens |
| A client got far broader access than intended | Wildcard registration (`albums.*`, `*`) under the default `wildcard` strategy |

## Debugging

- **Read the consent request** the app receives: `curl -s "http://127.0.0.1:4445/admin/oauth2/auth/requests/consent?consent_challenge=…" | jq '{requested_scope, skip, client: .client.client_id, subject}'`.
- **Compare requested and granted scope**: the callback's `scope` parameter, the token response's `scope`, and the token's introspection `scope` should agree.
- **List the user's grants** with the consent sessions endpoint, and check `remember`, `remember_for` and `handled_at`.
- **Test silent checks** with `prompt=none`: `consent_required` means no covering remembered grant; `login_required` means no remembered login.
- **Check `strategies.scope`** whenever a client gets a scope you did not expect.

## When to use what

| Need | Mechanism |
|---|---|
| Coarse access categories ("read photos", "manage albums") | Scopes |
| "Only this album", "transfer up to ₹5,000 to this account" | Rich Authorization Requests (`authorization_details`, [[02 - PAR, JAR and RAR]]) |
| "Only valid at this API" | Audience / resource indicators ([[03 - Resource Indicators and Audience]]) |
| "Asha may delete only her own photos" | The API's own authorization (Keto, [[07 - Fine-Grained Permissions with Keto]]), never scopes alone |
| Your own app, no third parties | Skip the consent screen (`skip_consent`) but keep scopes for least privilege |
| Third-party app | Always show consent, plain language, partial consent, remembered grants for confidential clients only |
| Silent session check | `prompt=none` |
| Force a fresh decision (new terms, high-risk scope) | `prompt=consent` |

## Key takeaways

- A scope is an authorization-server-defined string. It caps what a client may do for a user; the API must still check what the user may do.
- Four layers decide access: registered, requested, granted, and the user's own permissions. Clients must read the granted `scope` in the token response.
- Consent screens must show who is asking, what for, and for how long, and let the user untick scopes. Consent phishing exploits a screen users trust.
- Hydra remembers grants per subject and client, decides `skip` from the newest remembered grant only, and always re-asks public clients with custom-scheme redirects.
- Incremental authorization has no standard; in Hydra the user sees the full requested list again and the new token carries what was just granted.
- Revoking a grant in Hydra deletes its access and refresh tokens. Hydra's default `wildcard` scope strategy lets pattern registrations request any matching scope, including the pattern itself.

## Common misconceptions

- **"Scopes are permissions."** They limit the client, not the user. A token with `photos.delete` cannot delete what the user could not.
- **"The client gets the scopes it asks for."** The user or policy may grant fewer; the token response says what was granted.
- **"Consent is a formality for first-party apps, so third-party apps can skip it too."** Third-party consent is the user's only protection against an over-reaching or impersonating client.
- **"Revoking an app logs the user out."** It revokes the app's grant and tokens. The user's login session at the authorization server is separate (step 7 skipped login).
- **"Remember me means never asking again."** Hydra re-asks when scopes grow, when `prompt=consent` is sent, after `remember_for` expires, and always for public custom-scheme clients.

## Self-check questions

1. In step 2, what did the callback and token response tell PrintShop, and which RFC sentence requires it?
2. Why did step 3 show no consent screen, and what did the consent app still have to do?
3. What exactly did Hydra compare to decide `skip=false` in step 4?
4. Why did step 8 show the consent form despite "remember"?
5. What happened to tokens when Asha revoked PrintShop, and what did not happen to her login?
6. Give two reasons to set `strategies.scope: exact` in Hydra.

> [!success]- Answers
> 1. `scope=photos.read`, less than requested. RFC 6749 §3.3: if the issued scope differs from the requested one, the server "MUST include the "scope" response parameter to inform the client of the actual scope granted."
> 2. Hydra found a remembered grant (step 2) covering `photos.read` and sent `skip=true`; the consent app still had to call the accept endpoint (it chose not to show a screen).
> 3. The scopes in the request against the newest remembered grant for that subject and client (`photos.read`); `photos.write` and `albums.holiday-2026.read` were not covered.
> 4. PrintShop Mobile is a public client with a custom-scheme redirect URI, which cannot prove which app receives the response. Hydra only reuses remembered consent for public clients with `https` or localhost `http` redirects, following RFC 6749 §10.2.
> 5. The access tokens from steps 2 and 4 became inactive immediately, because Hydra deletes a revoked grant's tokens. Her Hydra login session was untouched, so the next request skipped login and showed only consent.
> 6. Registrations like `albums.*` otherwise authorize any scope starting with `albums.`, which may be broader than intended; and a client can request the literal pattern string as a scope, which is dangerous if any API interprets wildcards.

## Exercises

1. Run `demos/03-protocols/02-04-scopes-consent/run.sh`. Then change the consent app so that, when `skip=false`, it fetches the user's existing grants for the client and labels already-granted scopes as "already allowed" in the form. Which admin endpoint do you call?
2. Add `strategies: { scope: exact }` to `hydra.yml` and rerun. Which steps change, and how?
3. Make the consent app deny (`DENY=1`) in step 2 and show what PrintShop's callback receives.
4. Design scopes for an expense-claims API used by a mobile app, a finance team's BFF and a nightly export job. Which scopes does each client register for, and which decisions stay in the API's own authorization logic?

## What changed in your mental model?

Before: scopes are permissions, and the consent screen is a checkbox before the real work. After: scopes are a negotiation between client, user and authorization server that caps the client, never the user, and the result is stored state (a grant) that can be listed, remembered with care, and revoked together with every token it produced. What the user may actually do stays the API's decision.

## Can you explain this to a teammate?

A teammate wants to add a scope `admin` and give it to the internal dashboard "so admins can do admin things through the API". Explain in two minutes why the scope does not make anyone an admin, what the API must check instead, and what scope the dashboard should actually request.

## Red-team this design

> A platform registers every partner client with `scope: "*"` "to avoid support tickets when partners add features". Its consent app auto-accepts whenever Hydra sends `skip=true`, and otherwise shows the client's `logo_uri` and the raw scope strings. Consent is remembered forever (`remember_for: 0`). APIs check only that a token has *some* scope starting with the API's name (`photos*` for the photo API). Users cannot see or revoke their grants. Partners can register through dynamic registration.

What can go wrong?

> [!success]- Discussion
> - **`scope: "*"` under the wildcard strategy:** every partner may request any scope, including scopes for APIs it has nothing to do with. Register explicit scopes per partner and consider `strategies.scope: exact`.
> - **Raw scope strings and partner logos on the consent screen:** users cannot understand `photos.delete` versus `photos.read`, and self-registered logos make impersonation easy (consent phishing). Show plain-language descriptions and verified client identity.
> - **Forever-remembered consent:** a grant from years ago keeps silently issuing tokens. Set a `remember_for` and re-ask for sensitive scopes.
> - **Prefix scope checks at the API:** `photos*` accepts `photos.read` for a delete operation, and the literal `photos.*` a client may request. Check exact scope names per operation.
> - **No user-facing grant list:** users cannot revoke a client they no longer trust. Build one on `GET /admin/oauth2/auth/sessions/consent` and the revoke endpoint.
> - **Dynamic registration plus all of the above:** anyone can create a convincing client and harvest broad, permanent grants.

## Common interview and system-design question

*"How would you design scopes and consent for a public API with third-party apps?"* A strong answer defines scopes as coarse, plain-language capabilities (`resource.action`), keeps per-resource decisions in the API's own authorization layer, and says why a scope is a ceiling on the client, not a user permission. It describes consent screens with verified client identity, plain descriptions, partial consent and a clear deny; remembered consent only for authenticated (confidential) clients, with expiry; incremental authorization with the new scopes highlighted; and a user-facing page to review and revoke grants, where revocation also kills the grant's tokens. Strong candidates mention consent phishing, `prompt=consent` and `prompt=none`, RFC 9700's least-privilege and audience restriction, and RAR when scopes are too coarse.

## What to build next

Do exercise 1: a consent screen that shows what is new is the single most useful improvement to a real consent app. Then read [[05 - Refresh Tokens and Rotation]], which covers the scope that turns a one-time approval into long-term access: `offline_access`.

**Next:** [[05 - Refresh Tokens and Rotation]]
