#homelab #cloudflare #pulumi #golang #cgroups #incident

Hey all 👋

On Friday night my desktop froze solid. RAM full, swap thrashing, the mouse stuck mid-screen like a fly in amber. I held the power button.

It was only the second-worst thing I did that hour.

The worst was a single click, fifteen minutes earlier, and it took two public services down without a sound. I found out nineteen hours later, by accident, on my way to do something else.

First, the thing I was actually trying to do, which was move a handful of DNS records into git.

---

## 🧭 Fewer Clicks, More Commits

My Cloudflare setup was a pile of clicks. A tunnel called "home_k8s_cluster", with routes for `airflow.sanskararora.in` and `grafana.sanskararora.in` set in the dashboard, plus a few DNS records added by hand. All of it worked. None of it was written down anywhere I could diff.

The design, settled on 27 November, fits in a paragraph. Pulumi, with the program in the repo and one script, [`scripts/14-cloudflare.sh`](https://github.com/snskArora/lab/blob/e8dea6008724a99cbaf55b5361a7fe069baad3b7/scripts/14-cloudflare.sh), to drive it. A fresh tunnel named `homelab`, born as code and protected, so Pulumi refuses to delete it. Records and routes in one YAML file. Every change is a read-only `preview` first, then `up`, which shows the plan again and asks yes or no. Mail DNS and cert-manager's records stay by hand, so a typo of mine can't break mail or a certificate renewal.

The program also refuses bad input before anything reaches Cloudflare. My favourite refusal is the empty route list. In YAML, an empty list means "delete every route", and I wanted the program to refuse that sentence out loud.

The first version was in Go.

---

## 🧊 Go Big

Its first build fetched the Pulumi Cloudflare SDK and started compiling. RAM filled, swap thrashed, the mouse stopped, and you know the rest. That night has [[🧊 RCA - The Agent That Ate My RAM|its own RCA]], so here's the short version:

- The Cloudflare SDK for Go is generated code, and all of it is **one package**, with single files past 45,000 lines. Go compiles a package as one unit, so the whole thing sits in memory at once.
- `go vet` type-checked it, then `go build` compiled it. The same mountain, climbed twice.
- Go's caches were in `/tmp`, which on Debian 13 is tmpfs. RAM. I was keeping my build cache in the exact thing I was running out of.

Nothing reached Cloudflare or the cluster. But one detail changed the design: Pulumi's Go runtime compiles your program on every `preview` and `up`. So the very first preview, the "safe, read-only" one, would've climbed the same mountain.

Meanwhile, in a log store I wasn't looking at, one line had started repeating itself three times a minute. I had a compiler to fight.

---

## 🧱 The Cage

New rule: heavy jobs run in a box. 5 GiB of RAM, 6 threads, and every build goes through this:

```bash
systemd-run --user --scope --quiet -p MemoryMax=5G -p MemorySwapMax=0 -p CPUQuota=600% nice -n 19 <command>
```

That's a throwaway cgroup. If the command inside crosses 5 GiB, the kernel kills it inside the box and the desktop never notices. `MemorySwapMax=0` matters as much as the cap: without it, the caged job can still push itself into swap, and you get the same freeze in slow motion. The script also refuses to run at all if my user's systemd can't apply those limits, because an uncaged run is the one thing the cage exists to prevent.

The first caged build lasted about one line:

```plaintext
go: could not create module cache: mkdir /home/sunny/go/pkg/mod: permission denied
```

Go was installed in `~/go`. Go's default GOPATH is also `~/go`. So the module cache tried to move into the Go installation itself, like a tenant unpacking boxes in the landlord's bedroom. One `go env -w GOPATH=$HOME/.local/share/go` later, the build ran.

Then it died. At 5 GiB. Every time.

---

## 💀 Death by Frugality

The first suspect was my own cleverness. To save memory, the build used `GOFLAGS=-p=1`: one package at a time. Sounds frugal, right?

Here's the catch. When Go builds one package at a time, it hands the compiler `-c=GOMAXPROCS` backend workers, on the theory that if the build isn't parallel, the compiler can be. GOMAXPROCS was 6. So the one enormous package I was trying to protect got compiled by **six workers at once**, each with its own memory. I'd put the elephant on a diet by giving it six forks.

I pinned that package to one worker, turned optimisation off, and gave Go a soft memory limit so the garbage collector would sweat before the cage stepped in. The result, twice:

```plaintext
Terminated
ERROR: build failed (errors above)
```

"Terminated", not "killed", which confused me. The kernel did kill the compiler for crossing 5 GiB. Then systemd's default `OOMPolicy=stop` stopped the whole scope, which sent SIGTERM to `go build` before it could print "signal: killed". My script was looking for the word "killed". The cage worked perfectly. It just wrote a bad obituary.

The real conclusion took longer to swallow. Those flags only shrink the compiler's last stage. Most of the memory goes to parsing and type-checking that one package, and Go can't split a package. I looked for a published figure for how much RAM it needs and found none.

So the question stopped being "how do I make this compile in 5 GiB?" and became "why am I compiling this at all?"

---

## 🐍 ...and Go Home

Three options. Build the binary in GitHub Actions, where the free runners have 16 GB, and wait on CI before every preview. Raise the cap to 8 GiB or more, for an unknown target, on a 14 GiB machine the same package had already frozen once. Or rewrite it in Python with uv, where nothing compiles at all.

Python. `main.go` became [`__main__.py`](https://github.com/snskArora/lab/blob/e8dea6008724a99cbaf55b5361a7fe069baad3b7/infrastructure/iac/cloudflare/__main__.py): 146 lines, the same resources, the same checks, plus one the Go version never had.

```python
unknown = set(item) - allowed
if unknown:
    fail(f"{what} {item}: unknown keys {sorted(unknown)} (allowed: {sorted(allowed)})")
```

The Go version silently ignored unknown keys. So `proxy: true` where I meant `proxied: true` would've sailed straight through, and I'd have found out from a grey cloud where I expected an orange one.

Before any of it touched Cloudflare, the logic ran against stand-in Pulumi modules: 19 checks, 19 passes.

The cage is still there, a night guard at a demolished building, because nothing compiles anymore.

---

## 🔐 403, Take One

The script checks the API token before handing it to Pulumi. The first real run, on Saturday evening:

```plaintext
ERROR: token cannot read DNS records of sanskararora.in (needs Zone / DNS / Edit)
```

Fair enough. A zone's DNS records need a **Zone** policy on that zone. The account-level permissions with "DNS" in their names are other products, and "DNS Settings" sits right next to the real one in the list, like salt next to sugar. I fixed the token, and the check passed:

```plaintext
    token is active, sees zone sanskararora.in and the account's tunnels
```

Then the plan, the moment the whole design was built for:

```plaintext
    + cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared: (create) 🔒
        name     : "homelab"
    ...
    = cloudflare:index/dnsRecord:DnsRecord: (import)   grafana CNAME -> d84421c5...cfargotunnel.com, proxied
    = cloudflare:index/dnsRecord:DnsRecord: (import)   airflow CNAME -> d84421c5...cfargotunnel.com, proxied
    ...
Resources:
    + 3 to create
    = 4 to import
    7 changes
```

Three creates: Pulumi's own stack record, the tunnel (the 🔒 is the protection), and its routes. Four imports, which adopt my hand-made records at exactly today's values. Pulumi refuses an import whose values differ from what Cloudflare has, so adopting can't quietly change anything. Zero updates, zero deletes.

Next came the careful part: one pod onto the new tunnel, then the DNS, then the other pod. Zero downtime. Very grown-up.

Before starting, I glanced at the tunnel pods.

---

## 🚨 Sixty-Five Restarts Later

```plaintext
NAME                          READY   STATUS             RESTARTS         AGE
cloudflared-889dcf774-2fbd7   0/1     CrashLoopBackOff   65 (4m3s ago)    3h57m   (dell)
cloudflared-889dcf774-rdchl   0/1     CrashLoopBackOff   37 (3m44s ago)   40h     (msi)
```

Both of them. And their logs:

```plaintext
INF |  SUMMARY: Environment is healthy. cloudflared will use 'quic' as primary protocol.  |
ERR Register tunnel error from server side error="Unauthorized: Invalid tunnel secret" connIndex=0
```

Every network check passed, and then Cloudflare rejected the credential. The liveness probe killed each pod after about 30 seconds without a connection. [[🐈 Episode 11 - schrodingers cluster|Episode 11]] wanted dead connectors restarted instead of memorialized. They were restarted. Sixty-five times.

Which meant Airflow and Grafana were down on their public names. Since when?

This is the question [[🛋️ Episode 13 - Moving In|Episode 13]] was built to answer. VictoriaLogs holds every pod log in the cluster, so "since when" took two queries:

```plaintext
_time:3d "Invalid tunnel secret" | stats count() n, min(_time) first, max(_time) last
{"n":"3325","first":"2026-11-27T17:56:59Z","last":"2026-11-28T12:33:49Z"}

_time:3d "Registered tunnel connection" | stats count() n, max(_time) last_ok
{"n":"179","last_ok":"2026-11-27T17:42:10Z"}
```

Convert to IST. Last good connection: **23:12** on Friday. First rejection: **23:26:59**.

Fifteen minutes before my desktop froze.

The freeze took all of my attention, the reboot took the rest, and two public services stayed down for about nineteen hours while the evidence piled up at three rejections a minute. Nothing alerted, because there's no alerting yet.

So who did it? The Secret in the cluster hadn't changed since 30 August, and nothing in my repo rotates tokens. The change was on Cloudflare's side.

Then I remembered what I was doing on Friday evening.

I was on the old tunnel's page in the dashboard, fetching its token for the move. And I refreshed it. Refreshing a tunnel's token is how Cloudflare rotates it: a new secret is issued, and the old one stops working on the spot. The old one was the one my cluster was using.

The cherry on top: `passwords.json` had an entry waiting for that token, and its value was an empty string. I went to photocopy my house key and came home with neither the key nor the copy.

cloudflared told the truth 3,325 times, in plain English, to a log store nobody was reading.

And the careful zero-downtime cutover? You can't keep a dead tunnel up while you move off it. The cutover was now the fix.

---

## ✂️ Read It and Weep

The plan, in order:

```bash
bash scripts/14-cloudflare.sh import          # creates tunnel homelab, adopts the 4 records
bash scripts/14-cloudflare.sh tunnel-secret   # new run token -> passwords.json + Secret
kubectl -n cloudflared delete pod -l app=cloudflared   # pods restart with the new token
sed -i '/cnameTunnelId/d' infrastructure/iac/cloudflare/Pulumi.lab.yaml
bash scripts/14-cloudflare.sh up              # 2 CNAME updates -> new tunnel
```

What actually happened:

**`import`: 403.** The token had Cloudflare Tunnel **Read**. My pre-check only *listed* tunnels, which Read allows, so it had passed with a smile. With Tunnel Write, the tunnel `homelab` existed a few minutes later.

**`up`: 403.** DNS **Read**. Same gap, same smile. And to make it more fun, I'd deleted the pods before the new token reached the cluster, so they came back with the dead one and carried on crashing. A numbered list only helps if you follow the numbers.

**`tunnel-secret`, at last.** Both pods registered on the new tunnel at 18:24:08. The last "Invalid tunnel secret" in VictoriaLogs is at 18:24:02, six seconds earlier. The next `up` moved both CNAMEs, and the public names came back.

Total: 23:12 on Friday to 18:26 on Saturday. Nineteen hours and fourteen minutes.

The token ended the night with exactly three permissions: Tunnel Write on the account, DNS Write and Zone Read on the zone. Three permissions, and it took three 403s to find them, because a pre-flight that only reads proves that you can read. The old tunnel, kept around as a rollback, had a dead secret and nothing to roll back to. It's deleted.

---

## 🧠 What This Taught Me

- **A loud failure can hide a quiet one.** The freeze arrived fifteen minutes after the tunnel died and took every bit of my attention with it.
- **Rotating a credential is a deploy.** Know who's holding the old one before you click refresh.
- **A read check proves read.** Two of my three 403s walked past a pre-flight that said everything was fine.
- **Logs tell you when. Only alerts tell you that.** Nineteen hours of "Invalid tunnel secret" sat in VictoriaLogs, perfectly searchable, perfectly unread.
- **Cage heavy jobs, and refuse to run without the cage.** With a cgroup and swap off, "too big" is a killed job, not a frozen desktop.

## 📋 Quick Reference (For Skimmers)

| Purpose | Command |
| --- | --- |
| Run a job in a memory cage | `systemd-run --user --scope -p MemoryMax=5G -p MemorySwapMax=0 -p CPUQuota=600% <command>` |
| Move GOPATH out of the Go install | `go env -w GOPATH=$HOME/.local/share/go` |
| When did a log line first and last appear (LogsQL) | `_time:3d "<text>" \| stats count() n, min(_time) first, max(_time) last` |
| Restart pods without an annotation Flux doesn't own | `kubectl -n cloudflared delete pod -l app=cloudflared` |

## 🚀 What's Next

Alerting, now with a concrete reason: a "cloudflared not ready for five minutes" alert would've turned nineteen hours into five minutes. It goes to the top of the backlog.

The tunnel had a busier evening than I did, though. Within the hour it was carrying a third hostname, `sanskararora.in` itself, and by night a commit in my Obsidian vault was reaching the internet without me touching anything. That story is [[🪄 I Commit, It Ships - Two Sites, One Vault]].

## 💬 Final Thoughts

I set out to move a few DNS records into git. I ended up rewriting the program, caging my compiler, and collecting 403s like trading cards. The plan never showed me a surprise, because the surprises lived in a token and a button. cloudflared said "Invalid tunnel secret" 3,325 times. I just wasn't listening yet.

So: what's the quietest outage you ever caused, and how long before you noticed? Nineteen hours is the number to beat.

Popcorn 🍿, coffee ☕, UPS 🔌, two laminated cards 🪪, chart-source bookmark 🔖, a domain 🌐, a DHCP reservation 📌, a Pi 🥧 with a sticky note that says _channel 48_, a `passwords.json` 🔑, and now a 5 GiB cage 🧱 with nothing left to catch.
