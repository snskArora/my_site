#homelab #jellyfin #cloudflare #zerotrust #pulumi

Hey all 👋

Episode 14 ended with alerting at the top of the backlog, "now with a concrete reason instead of a vague one."

Alerting is still at the top of the backlog. It has company now.

Somewhere between Episode 14 and this one, a media server moved into the cluster. Then my friends found out about it. Their request was one line long: _can we watch from our place?_

One-line requests are how episodes start.

This one has a rule I made up at midnight, a bill I refused to pay, a plan that counted better than I did, and a door I left open for exactly one night. Hold on to that door. It comes back.

---

## 🍿 Previously, Off Screen

Jellyfin moved in on 29 November: Jellyfin 12.4 from the official chart, pinned to msi, transcoding on msi's Intel 10th gen iGPU through the Intel GPU device plugin, and a Grafana board from day one. Its videos came from a USB disk on msi, mounted read-only into the pod, one folder at a time.

The first disk was `hdd1`, a 2.5" drive rescued from an old laptop: NTFS and, as it turned out, SMR. It lasted two days before it went into the README as "retired until repaired." A Samsung T7 took its place on 1 December. Hold on to the T7 too. It gets its own episode.

At home, it was lovely. `jellyfin.lab.sanskararora.in`, through Envoy, with the wildcard certificate from [[🛋️ Episode 13 - Moving In|Episode 13]].

Outside the house, `*.lab` resolves to `10.10.10.1`. From a friend's flat, that is an address that leads nowhere.

---

## 🚫 The Obvious Answer Is Against the Rules

I already have a Cloudflare Tunnel. [[☁️ Episode 14 - Cloudflare, But Make It Code|Episode 14]] turned it into code. Add a hostname, point it at Jellyfin, one line of YAML, done before the popcorn.

Except Cloudflare's terms say no. On the Free, Pro and Business plans, the CDN is for web pages and websites; serving video through it needs one of their paid products, like Stream, or an Enterprise contract. Their docs also spell out that traffic through a tunnel's public hostname is CDN traffic. The Jellyfin forums put it more bluntly: streaming through a tunnel is against the terms, cached or not.

So the tunnel keeps serving the web pages it serves today. Video needs another door.

---

## 📏 What I Was Working With

Two speed tests, because one is an anecdote:

| | Fast.com | Cloudflare |
| --- | --- | --- |
| Download | 230 Mbps | 230 Mbps |
| Upload | 210 Mbps | 299 Mbps |
| Latency, idle | 6 ms | 17.5 ms |
| Packet loss | | 0% |

210 to 300 Mbps of upload is roughly twenty 1080p streams at once. Transcoding runs on Quick Sync, which handles H.264 and HEVC (10-bit included) and HDR tone mapping. The one gap is AV1: a 10th gen iGPU cannot decode it in hardware, so an AV1 file that needs transcoding lands on the CPU.

Bandwidth was never the problem. Compute was never the problem. The problem was a friend's phone and `10.10.10.1`.

---

## 🛒 Window Shopping

The usual suspects:

| Option | What it is | The catch |
| --- | --- | --- |
| Tailscale | Mesh VPN; Tailscale runs the coordination server | Free for up to 6 users. When a direct connection fails, traffic goes through Tailscale's shared relays: fine for SSH, painful for video |
| Headscale | My own Tailscale coordination server, with the official Tailscale apps | Needs a server on the public internet |
| NetBird | Open-source mesh with its own dashboard and relay | Self-hosted needs a server on the public internet; TV apps in beta |
| WireGuard | Point to point, in the kernel, nothing in between | Needs an inbound port at home |
| VPS + reverse proxy | Rent a public box, tunnel home from it | A monthly bill, and Jellyfin open to the whole internet |

Every row needs either an inbound port or a public server. I had a bad feeling about the inbound port.

---

## 🧱 Behind Bars

My first check: compare the IP from `curl ifconfig.me` with the one the speed test page showed. Same IP. So, no CGNAT?

Wrong test. Both show the address my traffic leaves from, so they always agree, with or without CGNAT. The real test is the WAN address on the router's own status page. If it is in `100.64.0.0/10`, or any private range, the ISP has another NAT in front of me.

It was. I am behind CGNAT. Nothing on the internet can open a connection to my house. Not WireGuard, not a port forward, nothing.

That killed WireGuard and port forwarding. The mesh options survive CGNAT, because both ends dial out, but when the two ends cannot reach each other directly, traffic falls back to a relay. With CGNAT at home and a friend on mobile data (always behind CGNAT), that is not the rare case. It is the common one.

A relay I control means a VPS. A VPS means a monthly bill. For a media server for my friends.

No.

---

## 🍞 Full Bread or No Bread

This is the rule I wrote down that night, and everything after it follows from it:

> Either my friends stream at full quality, or they do not stream. No slow relay, no "it works if you drop the bitrate", no monthly bill.

Full bread, or no bread.

The cleanest full bread is IPv6. No NAT at all: msi gets its own public address, WireGuard listens on one UDP port, and DNS publishes only an AAAA record. An IPv4-only friend simply cannot connect. There is no slow fallback, because there is no path for one. The rule enforces itself.

I checked. My connection has no IPv6.

IPv6 WireGuard went into the someday pile, fully designed. That left one question: is there anything free, with no inbound port, no VPS, and fast?

---

## 💸 What Cloudflare Would Charge

Before going around Cloudflare, I priced going through it properly.

- **Cloudflare Stream:** $5 per 1,000 minutes stored, $1 per 1,000 minutes delivered. A 200-movie library is about 24,000 minutes, so roughly $120 a month just to store it, and my friends would watch in Stream's player, not in Jellyfin.
- **Video through a tunnel, allowed:** Enterprise. "Contact sales."

Not homelab money. But reading Cloudflare's own page about video, one detail stood out. The rule is about traffic through a tunnel's **public hostname**. A tunnel can also carry **private network routes**, for Cloudflare's Zero Trust product and its WARP client. That is not the CDN. That is a VPN, with Cloudflare's network as the relay.

The Zero Trust free plan: $0, up to 50 users.

Same tunnel. Different product. No inbound port, because cloudflared already dials out. No VPS, because Cloudflare's edge is the relay, with capacity I do not pay for. CGNAT does not matter at all.

Is it full bread? That depends on how fast Cloudflare relays a big file from Bengaluru to a friend's phone, and the only honest answer is a test.


---

## 🧩 What Was Already There

This is where Episode 13 paid rent.

- **Envoy Gateway** answers on `10.10.10.1`. Every `*.lab` app goes through it.
- **TLS:** a wildcard certificate for `*.lab.sanskararora.in` from cert-manager, already on Envoy's HTTPS listener.
- **DNS:** `*.lab.sanskararora.in` is a public, DNS-only record pointing at `10.10.10.1`. Anyone can look it up. Only someone inside my network can reach it. That is exactly the shape a private route needs.
- **The timeout:** Jellyfin's HTTPRoute already had this, from the day it moved in:

```yaml
# Direct play is one long response per file; Envoy's default 15s route timeout would cut it.
timeouts:
  request: 0s
```

Past me had already fixed the bug future me was about to hit. I will take it.

So the whole design is one picture:

```mermaid
flowchart LR
  F["Friend's phone<br/>Cloudflare One client"] -->|WARP| E[Cloudflare edge]
  E -->|"private route 10.10.10.1/32"| T[tunnel homelab]
  T --> C[cloudflared in the cluster]
  C --> V["Envoy 10.10.10.1:443"]
  V -->|jellyfin.lab.sanskararora.in| J[Jellyfin on msi]
```

---

## 🧑‍💻 Zero Trust, as Code

Episode 14 put Cloudflare in Pulumi. So this goes into Pulumi too, not into the dashboard.

### Routes

One new setting in `Pulumi.lab.yaml`:

```yaml
lab-cloudflare:privateNetworks:
  - cidr: 10.10.10.1/32
    comment: Envoy gateway (*.lab apps incl. Jellyfin), for enrolled WARP devices
```

From that, the [program](https://github.com/snskArora/lab/blob/705c07b4c64be0abb3b0efa89abf8b6b162c25ca/infrastructure/iac/cloudflare/__main__.py) creates a tunnel route for each entry, turns on the Gateway proxy for TCP and UDP (private routing needs it), and puts the default device profile's split tunnel in **include** mode with only those addresses. On a friend's phone, WARP carries traffic for `10.10.10.1` and nothing else. Their Instagram never touches my tunnel.

Entries must be private and must not overlap, and they stay `/32`s on purpose. The tunnel is managed from Cloudflare's side, so there is no `warp-routing` switch to flip. The route is enough.

### People

Who may enroll is a list of email addresses. My repo is public. Those two facts do not mix.

So the list lives in `users.yaml`, next to the program, **gitignored**, with a role per person:

```yaml
users:
  - email: <me>
    role: admin
  - email: <a friend>
    role: user
```

From that file, the program builds a One-time PIN login, the WARP enrollment app with a policy listing every email, an "Admins" device profile, and three Gateway firewall rules, checked in this order:

| Rule | Who | What |
| --- | --- | --- |
| allow, precedence 1000 | admins | every private route, any port |
| allow, precedence 1010 | everyone | the shared routes, port 443 only |
| block, precedence 1020 | everyone | everything else on the routed addresses |

The split tunnel only decides what goes into the tunnel. The rules decide what is allowed at the other end. Client-side routing is not security. The rules are.

The emails go into Pulumi's state as secrets, encrypted there too. And the program has an opinion about a missing file: with `privateNetworks` set, no `users.yaml` means **stop**, not "zero users." Episode 14's program refused to hear "delete every route." This one refuses to hear "remove everyone," which is exactly what a run from a fresh clone on another machine would otherwise say.

Before any of it reached Cloudflare, the whole program ran offline against Pulumi's mock runtime: every resource built with the real config, and every bad `users.yaml` (missing, unknown role, duplicate email, uppercase email) stopped the run.

### Reading the plan, again

```plaintext
    + cloudflare:index/zeroTrustDeviceSettings:ZeroTrustDeviceSettings: (create)
    + cloudflare:index/zeroTrustAccessIdentityProvider:ZeroTrustAccessIdentityProvider: (create)
        name     : "One-time PIN"
    + cloudflare:index/zeroTrustDeviceDefaultProfile:ZeroTrustDeviceDefaultProfile: (create)
        includes : [ { address: "10.10.10.1/32" } ]
    + cloudflare:index/zeroTrustDeviceCustomProfile:ZeroTrustDeviceCustomProfile: (create)
        match    : [secret]
    + cloudflare:index/zeroTrustGatewayPolicy:ZeroTrustGatewayPolicy: (create)    x3
    + cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy: (create)
        includes : [secret]
    + cloudflare:index/zeroTrustTunnelCloudflaredRoute:ZeroTrustTunnelCloudflaredRoute: (create)
    + cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication: (create)
        type     : "warp"
warning: [WARNING] This resource cannot be destroyed from Terraform. If you create this resource, it will be present in the API until manually deleted.
Resources:
    + 10 to create
    17 unchanged
```

My checklist said 11. The plan said 10. I counted my own list again: ten items, and I had typed eleven. The plan was right and I was wrong, which is the whole reason the plan exists. Episode 14 taught me to read the plan. Episode 15 taught me the plan reads me back.

An old friend shows up in the output, too: `cannot be destroyed from Terraform`. In Episode 14 it was the tunnel config. Here it is the account-wide device settings and default profile. They always exist in an account, so Pulumi can change them but never delete them.

And `17 unchanged`: the DNS records, the tunnel, its routes, the flux-hooks app. Nothing I did not ask for.

### Small surprises

- My Zero Trust team had a default, random name. I renamed it. Nothing in the repo depended on it: the flux-hooks app authenticates with a service token, which does not care what the team is called.
- The dashboard has no "WARP Client" menu anymore. Device profiles live under Team & Resources -> Devices -> Device profiles, and the app is now "Cloudflare One Client (formerly WARP)".
- Jellyfin's "Known proxies" setting turned out to be pointless here. Private routing works below HTTP, so every friend reaches Envoy from cloudflared's pod. Jellyfin will never see a friend's real IP, so limits go per user, not per network.

---

## 🛠️ Admin Perk: kubectl From Anywhere

If my friends get Jellyfin, the admin gets the cluster. One more entry, marked admin-only:

```yaml
  - cidr: 10.10.1.10/32
    comment: MicroK8s API server (msi)
    adminOnly: true
```

```plaintext
    ~ gateway-allow-admins   traffic: "net.dst.ip in {10.10.10.1/32}" => "net.dst.ip in {10.10.10.1/32 10.10.1.10/32}"
    ~ device-profile-admins  includes: + { address: "10.10.1.10/32", description: "MicroK8s API server (msi)" }
    ~ gateway-block-private  traffic: "net.dst.ip in {10.10.10.1/32}" => "net.dst.ip in {10.10.10.1/32 10.10.1.10/32}"
    + private-route-10-10-1-10-32
Resources:
    + 1 to create
    ~ 3 to update
    24 unchanged
```

One route, three edits, and nothing on the users' side moved. A friend's phone does not even route `10.10.1.10`, and if it tried, the block rule would answer. `/32` instead of the whole LAN is on purpose: WARP exposes the API server, not SSH, not anything else on msi.


---

## 🚪 The Door I Left Open

Now, the door I told you to hold on to.

After the plan applied, I went back over what a friend can actually reach. The user rule says: `10.10.10.1`, port 443.

`10.10.10.1:443` is Envoy. Envoy serves Jellyfin. Envoy also serves Grafana. And every other `*.lab` app, because they all share one IP and one wildcard certificate, which was the entire point of Episode 13.

So for one night, my friends' "Jellyfin access" was "every login page in my lab." Grafana still asks for a password, so nothing leaked. But that is not what I meant, and "it still has a password" is not a security model.

The fix is one selector. Cloudflare Gateway's network rules can match the **SNI**: the hostname a client announces at the very start of a TLS connection, before any encryption kicks in. It only works on port 443, which is exactly the port users get.

```yaml
lab-cloudflare:userHosts:
  - jellyfin.lab.sanskararora.in
```

And the user rule becomes:

```plaintext
net.dst.ip in {10.10.10.1/32} and net.dst.port == 443 and net.sni.host in {"jellyfin.lab.sanskararora.in"}
```

Grafana's hostname does not match, so the connection falls through to the block rule. Admins are not limited by hostname. And the program refuses a `userHosts` that is missing, has a wildcard, or names a host outside my zone, because a wildcard here would quietly reopen the door I just closed.

The test is boring, which is the point: enrolled as a user, Jellyfin loads and Grafana times out.


---

## 🧠 What This Taught Me

- **Read the terms before you route.** The tunnel could carry video. That does not make it allowed to.
- **`ifconfig.me` and a speed test can never disagree.** CGNAT shows up on the router's WAN page, not on a website.
- **Write the constraint down.** "Full bread or no bread" killed three options in one sentence and made the last one easy to judge.
- **Same tunnel, different product.** A public hostname is the CDN. A private route is Zero Trust. The price and the rules follow the product, not the cable.
- **Email addresses do not go in a public repo.** A gitignored file, secrets in state, and a program that stops when the file is missing instead of deleting everyone.
- **Split tunnels route. Firewall rules decide.** "The client will not send it" is not the same as "the other end will not accept it."
- **One IP serving many apps makes IP rules too coarse.** Match the SNI.
- **The plan counts better than I do.**

---

## 🚀 What Is Next

The door works. The room behind it has a problem: the T7 is **83% full**. More friends means more requests, more requests means more videos, and there are about 150 GB left.

The plan: one more SSD, two old HDDs, RAID, a backup, the works. What actually happened involved a Dell that would not boot, a terminal that would not leave a folder, and a line in `/etc/fstab` with no UUID in it.

Next episode: [[🧈 Episode 16 - Butter Late Than Never]].

And yes, alerting is still at the top of the backlog. It is getting comfortable up there.

---

## 💬 Final Thoughts

The request was "can we watch from our place?" The answer turned out to be a VPN I do not run, a relay I do not pay for, and a firewall I describe in YAML. Zero rupees a month, zero inbound ports, and every rule reviewable in a pull request.

The part I am proudest of is none of that. It is the night after `up`, when I went back and asked "what can a friend actually reach?", and did not like the answer. Nothing broke. Nothing had to.

This list started as popcorn and ended up holding a lockfile, so it retires here. One last time, the way it was meant to be, one word per episode:

A gauntlet 🧤, stitches 🧵, sage 🌿, tea 🫖, black coffee ☕, sauce 🥫, a spare key 🗝️, flowers 💐, carrots 🥕, a name tag 🏷️, a box 📦, pie 🥧, a houseplant 🪴, an umbrella ☂️, and full bread 🍞.

Six of those are groceries. Episode 1 did call this a culinary disaster.
