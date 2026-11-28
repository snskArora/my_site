#homelab #kubernetes #microk8s #gitops #cloudflare #pulumi #iac #python #uv #golang #systemd #cgroups #cloudflared #victorialogs #incident

Hey all 👋

Episode 13 ended with a promise and a prophecy.

The promise was in "What Is Next": _Cloudflare as code. The tunnel's routes and the DNS records I added by hand move out of the Cloudflare dashboard and into git, with Pulumi in Go, with a plan to review before anything applies._

The prophecy was the last paragraph: _The next time this cluster lies to me, I will at least have the logs of the process doing the lying._

Both came true. Neither came true the way I pictured it.

The promise said Go. The code is Python, and Go took my desktop down on its way out. The promise said "a plan to review before anything applies." Cloudflare said 403. Then 403 again. Then 403 a third time, each for a different reason. And the prophecy? The logs did have the exact second something broke: **23:26:59 on Friday night**. They had it the whole time. Nobody read them for nineteen hours.

Hold on to that timestamp. It comes back.

---

## 🧭 The Plan

Before this episode, my Cloudflare setup was a pile of clicks. A tunnel called "home_k8s_cluster" (id `d84421c5`), its routes set in the dashboard: `airflow.sanskararora.in` and `grafana.sanskararora.in`, both served by cloudflared in the cluster, two replicas, one per node. Plus DNS records I had added by hand: `*.lab.sanskararora.in` pointing at Envoy's LAN IP from Episode 13, `postgres.sanskararora.in`, and the proxied CNAMEs for the two public names. All of it worked. None of it was written down anywhere I could diff.

The design, settled on 27 November:

| Decision   | Chosen                                                                                                                                             | Why                                                                                                                                                             |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool       | Pulumi, with the program in the repo at `infrastructure/iac/cloudflare`                                                                            | Infrastructure as code, with a plan I can read before anything applies<br>Not Terraform because i can extend py/go very easily.                                 |
| Scope      | `*.lab`, `postgres`, the tunnel, its routes, and one CNAME per tunnel hostname                                                                     | The apex, `www`, `_dmarc`, `_domainconnect` and cert-manager's `_acme-challenge` records stay by hand, so a typo cannot break mail DNS or a certificate renewal |
| Tunnel     | A fresh tunnel named `homelab`, created by Pulumi and **protected** (Pulumi refuses to delete it)                                                  | A tunnel that is code from birth. The first plan was to import the old one                                                                                      |
| Data       | Records and routes live in `Pulumi.lab.yaml`; the program loops over them                                                                          | Most changes are a YAML edit                                                                                                                                    |
| Plan first | Every change is a `preview` (read-only), then `up`, which shows the plan again and asks yes or no                                                  | Nothing applies without me reading it first                                                                                                                     |
| State      | Pulumi's file backend in `~/.local/state/pulumi` on sunny, my desktop                                                                              | No external account. Lose the state, and I re-import                                                                                                            |
| Secrets    | Pulumi's passphrase is generated once into `passwords.json` and handed over through a temp file                                                    | Never on a command line                                                                                                                                         |
| Runner     | [`scripts/14-cloudflare.sh`](https://github.com/snskArora/lab/blob/e8dea6008724a99cbaf55b5361a7fe069baad3b7/scripts/14-cloudflare.sh), run by hand | GitHub Actions with remote state is in the backlog                                                                                                              |

Two smaller choices turned out to matter:

- **The project is called `lab-cloudflare`, not `cloudflare`.** In Pulumi, `cloudflare:` is the provider's own config namespace. A project with the same name would mix my keys with the provider's, and that is a debugging session I would rather skip.
- **A `cnameTunnelId` setting** keeps the CNAMEs pointed at the old tunnel while the new one comes up. Delete that one line, run `up`, and they switch. A controlled cutover in one edit. (I never got to use it the careful way. We will get there.)

The program also refuses bad input before anything reaches Cloudflare: names outside the zone or with uppercase, an invalid IP, a duplicate record, a CNAME next to another record on the same name, a route hostname that is also listed as a record, a service URL without a scheme, and an empty route list. That last one matters most. An empty list in YAML means "delete every route," and I wanted the program to refuse that sentence out loud.

Then I went to build it.

---

## 🧊 The Freeze

The first version was in Go. At about 23:42 on Friday, its build fetched the Pulumi Cloudflare SDK and started compiling it. RAM filled, swap thrashed, the mouse stopped moving, and I held the power button.

That night already has [[🧊 RCA - The Agent That Ate My RAM|its own RCA]], so here is the short version:

- The Cloudflare SDK for Go is generated code, and all of it is **one package**, with single files past 45,000 lines. Go compiles a package as one unit, so the whole thing sits in memory at once.
- `go vet` type-checked it, then `go build` compiled it. The same mountain, climbed twice.
- Go's module and build caches were in `/tmp`, which on Debian 13 is tmpfs. RAM. Two provider versions and an earlier build cache were already sitting in memory before the compiler even started.

Nothing reached Cloudflare or the cluster. `go.mod` and `go.sum` were written, and nothing was built.

The detail that changed the design came from Pulumi itself: **Pulumi's Go runtime compiles your program on every `preview` and `up`** (cached after the first time). So the very first preview, the "safe, read-only" one, would have done exactly the same compile. Three rules came out of the night: know how heavy a job is before running it, run heavy jobs in a cage, and never put caches in `/tmp`.

And one thing I did not know yet. Fifteen minutes before the freeze, at 23:26:59, something else had broken. Not on my desktop. The freeze and the reboot covered it up perfectly.

---

## 🧱 The Cage

New plan: compile the Go program once into a binary, and tell Pulumi to run the binary instead of compiling (`runtime.options.binary` in `Pulumi.yaml`). And this time, the compile happens in a box.

I set the size of the box: 5 GiB of RAM and 6 threads. Every build and every Pulumi command goes through this:

```bash
systemd-run --user --scope --quiet -p MemoryMax=5G -p MemorySwapMax=0 -p CPUQuota=600% nice -n 19 <command>
```

That is a transient cgroup scope. If the command inside crosses 5 GiB, the kernel kills it inside the scope, and the desktop never notices. `MemorySwapMax=0` matters as much as the memory cap: without it, the caged job can still push itself into swap, and you get the same freeze in slow motion. earlyoom stays installed as the second layer.

And the script refuses to run at all if my user's systemd cannot control memory and CPU, because an uncapped run is exactly the thing the cage exists to prevent:

```bash
capped() {
  local ctl
  ctl="/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers"
  if ! { grep -qw memory "$ctl" 2>/dev/null && grep -qw cpu "$ctl"; }; then
    die "user systemd cannot cap memory and CPU here ($ctl); refusing to run uncapped"
  fi
  systemd-run --user --scope --quiet -p MemoryMax=5G -p MemorySwapMax=0 -p CPUQuota=600% nice -n 19 "$@"
}
```

### Sidequest: GOPATH == GOROOT

The first caged build lasted about one line:

```plaintext
==> Building bin/lab-cloudflare (capped; the first build downloads modules and takes minutes)
go: could not create module cache: mkdir /home/sunny/go/pkg/mod: permission denied
```

Go was installed in `~/go`. Go's default GOPATH is also `~/go`. So the default module cache, `~/go/pkg/mod`, landed inside the Go installation itself, which is not writable. Two things living at the same address. Episode 10 would be proud.

I fixed it for the whole machine instead of inside the script: `go env -w GOPATH=$HOME/.local/share/go`, which is stored in `~/.config/go/env`. A gotcha for future me: Go makes its module cache read-only on purpose, so run `go clean -modcache` before deleting a Go install, or `rm -rf` will argue with you.

---

## 💀 Death at the Cap

With the paths fixed, the build ran. Then it died. At 5 GiB. Every time.

The first suspect was my own cleverness. To save memory, the build used `GOFLAGS=-p=1`: build one package at a time. Sounds frugal, right?

Here is the catch. When Go builds one package at a time, it gives the compiler `-c=GOMAXPROCS` backend workers, on the theory that if the build is not parallel, the compiler can be. GOMAXPROCS was 6. So the one huge package I was trying to protect got compiled by **six workers at once**, each with its own memory.

"One at a time" made the one thing that mattered more parallel, not less.

The fix attempt: one backend worker for the SDK package only, optimisation off (the program runs for seconds; it does not need to be fast), and a soft memory limit so Go's garbage collector works hard before the cage has to step in:

```bash
GOFLAGS=-p=1 GOMAXPROCS=6 GOMEMLIMIT=4GiB go build -trimpath \
  -gcflags="github.com/pulumi/pulumi-cloudflare/sdk/v6/go/cloudflare=-c=1 -N -l" -o bin/lab-cloudflare .
```

Result, twice:

```plaintext
==> Building bin/lab-cloudflare (capped; the first build downloads modules and takes minutes)
Terminated
ERROR: build failed (errors above)
```

"Terminated", not "killed". That one confused me. The kernel did kill the compiler for crossing 5 GiB. Then systemd's default `OOMPolicy=stop` stopped the whole scope, which sent SIGTERM to `go build` before it could print "signal: killed". The script was looking for the word "killed", so it printed a generic error. The cage worked perfectly. It just wrote a bad obituary.

The real conclusion took longer to accept. Those backend flags only shrink the compiler's last stage. Most of the memory goes to parsing and type-checking that one package, and Go cannot split a package. I looked for a published figure for how much RAM it needs. I found none.

So the question stopped being "how do I make this compile in 5 GiB?" and became "why am I compiling this at all?"

---

## 🐍 Go -> Python

Three options on the table:

1. **Build the binary in GitHub Actions.** The repo is public, so the free runners have 16 GB of RAM. Download the binary, verify a build attestation. Go stays, nothing heavy runs on my desktop. But every code change means a push and a CI wait before I can even preview.
2. **Rewrite in Python with uv.** No compile step at all.
3. **Raise the cap to 8 GiB or more.** For an unknown target, on a 14 GiB machine, for a package that had already frozen it once. No.

I went with 2.

The rewrite was smaller than I feared. `main.go` became [`__main__.py`](https://github.com/snskArora/lab/blob/e8dea6008724a99cbaf55b5361a7fe069baad3b7/infrastructure/iac/cloudflare/__main__.py), 146 lines with the same resources and the same checks, plus one check the Go version never had: **unknown keys are refused**. The Go version silently ignored them, so `proxy: true` instead of `proxied: true` would have sailed straight through, and I would have found out from a grey cloud where I expected an orange one.

```python
unknown = set(item) - allowed
if unknown:
    fail(f"{what} {item}: unknown keys {sorted(unknown)} (allowed: {sorted(allowed)})")
```

The rest of the switch:

- `Pulumi.yaml` says `runtime: python` with `toolchain: uv`. `pyproject.toml` says `pulumi>=3.278.0,<4` and `pulumi-cloudflare>=6.24.0,<7`, on Python 3.13 (Debian's own). `uv.lock` pins the exact versions and is committed.
- The Python API names were checked against the Pulumi registry pages for provider v6.24.0, not guessed from the Go ones.
- Before anything touched Cloudflare, the logic ran against stand-in Pulumi modules: **19 out of 19 checks passed**, covering import mode, the CNAME target switch, and every validation refusal.
- The script's `build` became `install` (`uv sync`, inside the same cage). Before every Pulumi command, it checks that the installed packages match the lock with `uv sync --locked --offline`, so nothing ever downloads outside `install`.

Nothing compiles anymore. The cage is still there. It just has nothing left to catch.

---

## 🔐 Forbidden, Part One

The script checks the Cloudflare API token before handing it to Pulumi: is it active, does it belong to the account, can it see the zone, its DNS records and the tunnels? The first real run, on Saturday at 17:57:

```plaintext
curl: (22) The requested URL returned error: 403
ERROR: token cannot read DNS records of sanskararora.in (needs Zone / DNS / Edit)
```

The check was right: the token had no permission on the zone's DNS records. Two things made it slower to fix than it should have been:

- **Scope.** A zone's DNS records need a **Zone** policy on that zone. Account-level permissions with "DNS" in their name are other products, and "DNS Settings" sits right next to the real one in the list.
- **Naming.** The new dashboard calls permissions "Read" and "Write", grouped by scope. Older docs, and my own error message, say "Zone / DNS / Edit". Same thing, different words.

After the fix, the pre-check passed:

```plaintext
    token is active, sees zone sanskararora.in and the account's tunnels
```

It could read the zone. It could read the records. It could read the tunnels.

_Read._ Remember that word.

---

## 🔍 Reading the Plan

`install`, then `import-preview`. The first run created the stack `lab`, generated Pulumi's passphrase, downloaded the provider plugin, and printed the plan:

```plaintext
    token is active, sees zone sanskararora.in and the account's tunnels
    generated .pulumi.passphrase
Created stack 'lab'
Previewing update (lab):
+ pulumi:pulumi:Stack: (create)
    + cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared: (create) 🔒
        configSrc: "cloudflare"
        name     : "homelab"
    + cloudflare:index/zeroTrustTunnelCloudflaredConfig:ZeroTrustTunnelCloudflaredConfig: (create)
        config   : { ingresses: [ airflow..., grafana..., { service: "http_status:404" } ] }
warning: [WARNING] This resource cannot be destroyed from Terraform. If you create this resource, it will be present in the API until manually deleted.
    = cloudflare:index/dnsRecord:DnsRecord: (import)   *.lab.sanskararora.in A 10.10.10.1
    = cloudflare:index/dnsRecord:DnsRecord: (import)   grafana CNAME -> d84421c5...cfargotunnel.com, proxied
    = cloudflare:index/dnsRecord:DnsRecord: (import)   airflow CNAME -> d84421c5...cfargotunnel.com, proxied
    = cloudflare:index/dnsRecord:DnsRecord: (import)   postgres A 10.10.10.3
Resources:
    + 3 to create
    = 4 to import
    7 changes
```

Line by line:

- **3 creates:** Pulumi's own stack record (always created on a first run), the tunnel (the 🔒 means protected), and its route config, with a 404 catch-all at the end so an unknown hostname gets a clean "not found".
- **4 imports, with exactly today's values.** `import` adopts the hand-made records instead of creating new ones, and Pulumi refuses an import whose values differ from what Cloudflare has. Adopting cannot quietly change anything.
- **0 updates, 0 deletes.**
- **The warning** is about the tunnel config: Cloudflare has no way to delete it on its own. It goes away with the tunnel, which is protected anyway.

This was the moment the whole design was for: a plan I could read line by line before anything happened. Next came the careful cutover: one pod onto the new tunnel, then the DNS, then the other pod. Zero downtime.

Before starting, I glanced at the tunnel pods.

---

## 🚨 The Silent Outage

```plaintext
NAME                          READY   STATUS             RESTARTS         AGE
cloudflared-889dcf774-2fbd7   0/1     CrashLoopBackOff   65 (4m3s ago)    3h57m   (dell)
cloudflared-889dcf774-rdchl   0/1     CrashLoopBackOff   37 (3m44s ago)   40h     (msi)
```

Both of them. CrashLoopBackOff. Sixty-five restarts on one, thirty-seven on the other.

The logs:

```plaintext
INF |  SUMMARY: Environment is healthy. cloudflared will use 'quic' as primary protocol.  |
ERR Register tunnel error from server side error="Unauthorized: Invalid tunnel secret" connIndex=0
INF Retrying connection in up to 16s
...
INF Initiating graceful shutdown due to signal terminated ...
```

Every network check passed, and then Cloudflare rejected the credential. The `/ready` liveness probe killed each pod after about 30 seconds without a connection. Episode 11 wanted dead connectors restarted instead of memorialized. They were restarted. Sixty-five times.

Which meant `airflow.sanskararora.in` and `grafana.sanskararora.in` were down. Since when?

This is the question Episode 13 was built to answer. VictoriaLogs holds every pod log in the cluster, so "since when" took two queries:

```plaintext
_time:3d "Invalid tunnel secret" | stats count() n, min(_time) first, max(_time) last
{"n":"3325","first":"2026-11-27T17:56:59Z","last":"2026-11-28T12:33:49Z"}

_time:3d "Registered tunnel connection" | stats count() n, max(_time) last_ok
{"n":"179","last_ok":"2026-11-27T17:42:10Z"}
```

Convert to IST. Last good connection: **23:12** on Friday. First rejection: **23:26:59**.

Told you it would come back.

Fifteen minutes before my desktop froze, the tunnel died. The freeze took all of my attention, the reboot took the rest, and two public services stayed down for about **nineteen hours**. Meanwhile the evidence piled up in VictoriaLogs at roughly three rejections a minute. Nothing alerted, because there is no alerting yet. I found it by accident, on my way to do something else.

### Who killed it

The Secret in the cluster had not changed since 30 August, and it still decoded to the old tunnel, `d84421c5`. So the change was on Cloudflare's side. "Invalid tunnel secret" means the tunnel's token was refreshed, or the tunnel was recreated. Nothing in my repo rotates tokens.

Then I remembered what I was doing on Friday evening.

I was on the old tunnel's page in the Cloudflare dashboard, getting its token for the move. And I refreshed it. Refreshing a tunnel's token is how Cloudflare rotates it: a new secret is issued, and the old one stops working on the spot. The old one was the one my cluster was using.

The cherry on top: `passwords.json` had a `.cloudflare.tunnel` entry waiting for that token. Its value was an empty string. The token I went to the dashboard to copy was the token I killed, and the copy never even made it into the file.

Episode 13 said that the next time this cluster lied to me, I would at least have the logs. It did not even lie. cloudflared told the truth 3,325 times, in plain English, to a log store nobody was reading.

And the careful zero-downtime cutover? It no longer mattered. You cannot keep a dead tunnel up while you move off it. The cutover was now the fix.

---

## ✂️ The Cutover, Now the Fix

The plan, in order:

```bash
bash scripts/14-cloudflare.sh import          # creates tunnel homelab, adopts the 4 records
bash scripts/14-cloudflare.sh tunnel-secret   # new run token -> passwords.json + Secret
kubectl -n cloudflared delete pod -l app=cloudflared   # pods restart with the new token
sed -i '/cnameTunnelId/d' infrastructure/iac/cloudflare/Pulumi.lab.yaml
bash scripts/14-cloudflare.sh up              # 2 CNAME updates -> new tunnel
```

The pods get deleted rather than `kubectl rollout restart`ed, because a restart adds an annotation that is not in git, and Flux owns that Deployment.

What actually happened:

**18:16, `import`. 403 number two.**

```plaintext
error: POST "https://api.cloudflare.com/client/v4/accounts/<account>/cfd_tunnel": 403 Forbidden
{"success":false,"errors":[{"code":10000,"message":"Authentication error", ...}]}
```

The token had Cloudflare Tunnel **Read**. The pre-check only listed tunnels, which Read allows, so it passed. The four record imports went through; the tunnel did not. Re-running was safe. With Tunnel **Write**, the tunnel `homelab` existed by 18:20: id `48687290`, with its route config.

**18:21, `up`. 403 number three.**

```plaintext
~ content: "d84421c5-....cfargotunnel.com" => "48687290-....cfargotunnel.com"
error: PUT "https://api.cloudflare.com/client/v4/zones/<zone>/dns_records/<id>": 403 Forbidden ... "code":10000,"message":"Authentication error"
```

DNS **Read**. Same gap: the pre-check only read records. To make it more fun, the new run token had not reached the cluster yet, so the pods I had deleted came back with the same dead token and kept crashing. A numbered list only helps if you follow the numbers.

**18:24:08.** With `tunnel-secret` done (and DNS Write on the token, ready for the next `up`), both pods registered on the new tunnel. The last "Invalid tunnel secret" in VictoriaLogs is six seconds earlier, at 18:24:02.

**18:26.** The next `up` moved both CNAMEs to `48687290`, and the public names came back.

Checked afterwards: both pods `1/1 Running` on tunnel `48687290`. Grafana's `/login` returns 200. Airflow's `/api/v2/auth/login` returns a 307 to `https://airflow.sanskararora.in/auth/login/`, staying on the public name, so the Episode 13 fix still holds. And `sanskararora.in` returns 200, which at this point is still a GoDaddy placeholder page. Not for long.

Total downtime: 23:12 on Friday to 18:26 on Saturday. Nineteen hours and fourteen minutes.

The old tunnel was supposed to stay around for a few days as a rollback. With a dead secret it could not roll anything back, so it is deleted. And the token ended up with exactly what this scope needs:

| Policy | Resources | Permission |
| --- | --- | --- |
| Account | the account | Cloudflare Tunnel Write |
| Zone | sanskararora.in | DNS Write |
| Zone | sanskararora.in | Zone Read |

Three permissions. It took three 403s to find them.

---

## 🧠 What This Taught Me

- **`/tmp` is not a disk on every machine.** On Debian 13 it is RAM, and a build cache there is a memory leak with extra steps.
- **Put heavy jobs in a cage, and make the script refuse to run without it.** With a cgroup scope and swap off, "too big" becomes a killed job instead of a frozen desktop.
- **Pick the IaC language with the SDK's size in mind.** The Cloudflare provider's Go SDK did not compile in 5 GiB with every trick I had. Python needs no compile.
- **"One package at a time" can make one package use more memory, not less.** `-p=1` hands the compiler GOMAXPROCS backend workers.
- **"Terminated" can mean "killed."** After an OOM kill, systemd stops the whole scope, so the process you are watching gets SIGTERM instead. Look for both.
- **A read check proves read.** Read and Write are separate permissions, and a pre-flight that only lists things passes with Read. Two of my three 403s got past a check that said everything was fine.
- **`import` with exact values is the safe way to adopt hand-made resources.** Pulumi refuses instead of quietly changing them.
- **Rotating a credential is a deploy.** Refreshing a token in a dashboard is a production change for everything that still holds the old one. Know who holds it before you click.
- **Logs tell you when. Only alerts tell you that.** Nineteen hours of "Invalid tunnel secret" sat in VictoriaLogs while nobody looked.
- **A loud failure can hide a quiet one.** The freeze came fifteen minutes after the tunnel died and took every bit of my attention with it.

---

## 🚀 What Is Next

**Alerting**, now with a concrete reason instead of a vague one. A "cloudflared not ready for five minutes" alert would have turned nineteen hours into five minutes. It goes to the top of the backlog.

Then the rest of it:

- Pulumi from GitHub Actions with remote state. The state only lives on sunny today.
- A login wall in front of the metrics and VictoriaLogs UIs (Envoy Gateway `SecurityPolicy`).
- Postgres backups, a key vault, kubelet authorization, Flux reporting status back to GitHub.
- And the old list: the NodeMCU is still waiting for its `10.10.2.x`. The third voter is still a hole.

But the very next thing happened that same evening. At 18:26 the tunnel came back carrying two hostnames. By 19:12 it was carrying a third: `sanskararora.in` itself, and the GoDaddy page was gone. By 22:00, a commit in my Obsidian vault reached the internet in under five minutes without me touching anything in between. That story got its own post: [[🪄 I Commit, It Ships - Two Sites, One Vault]].

---

## 💬 Final Thoughts

I set out to move a handful of DNS records into git. I ended up rewriting the program in another language, building a cage for my compiler, collecting three 403s like trading cards, and finding out that my own click had taken two services down nineteen hours earlier.

The design still did its job, just not the job I expected. The plan never showed me a surprise, because the surprises were never in the plan. They were in a token's permissions and a button in a dashboard. What the plan did give me was a cutover I could run under pressure without improvising: import, secret, pods, CNAMEs. When the careful zero-downtime move turned into an emergency fix, the script did not care. It ran the same steps.

Episode 13 promised I would have the logs of the process doing the lying. Turns out nothing was lying. cloudflared said "Invalid tunnel secret" three thousand three hundred and twenty-five times. I just was not listening yet.

Popcorn 🍿, coffee ☕, UPS 🔌, two laminated cards 🪪, chart-source bookmark 🔖, a domain 🌐, a DHCP reservation 📌, a Pi 🥧 with a sticky note that says _channel 48_, a `passwords.json` 🔑, and now a 5 GiB cage 🧱, a `uv.lock` 🔒, a token that can do exactly three things 🎫, and a tunnel named `homelab` 🚇 that Pulumi will not let anyone delete. Including me.
