#homelab #jellyfin #cloudflare #zerotrust #pulumi

Hey all 👋

At the end of November a media server moved into the cluster, and then my friends found out. Their entire request: _can we watch from our place?_

Easy. I already have a tunnel from the internet into my cluster. It's fast, it's free, and since [[☁️ Episode 14 - Cloudflare, But Make It Code|Episode 14]] it's even code. One line of YAML, done before the popcorn.

I wasn't allowed to use it.

What I ended up with costs zero rupees, opens zero ports, and runs through that very same tunnel anyway. And for exactly one night, it let my friends knock on every door in the lab, which was not the brief.

---

## 🚫 Terms and Conditions Apply

Some context first. Jellyfin runs on msi, transcodes on msi's Intel iGPU, and reads its videos from a USB disk: a Samsung T7, after the first disk (rescued from an old laptop) lasted two whole days. At home it's lovely: `jellyfin.lab.sanskararora.in`, through Envoy, with the wildcard certificate from [[🛋️ Episode 13 - Moving In|Episode 13]].

Outside the house, `*.lab` resolves to `10.10.10.1`, which from a friend's flat is about as useful as directions that begin "from my kitchen". Hence the tunnel: add a hostname, point it at Jellyfin, done.

Except Cloudflare's terms say no. On the Free, Pro and Business plans, the CDN is for web pages; serving video through it needs one of their paid products or an Enterprise contract. Their docs also spell out that traffic through a tunnel's public hostname *is* CDN traffic. The Jellyfin forums put it more bluntly.

So the tunnel keeps serving the web pages it serves today. Video needs another door.

---

## 🛒 Window Shopping

The usual suspects:

| Option | What it is | The catch |
| --- | --- | --- |
| Tailscale | Mesh VPN; Tailscale runs the coordination server | Free for up to 6 users. When a direct connection fails, traffic goes through shared relays: fine for SSH, painful for video |
| Headscale | My own coordination server, official Tailscale apps | Needs a server on the public internet |
| NetBird | Open-source mesh with its own relay | Self-hosted needs a public server; TV apps in beta |
| WireGuard | Point to point, in the kernel, nothing in between | Needs an inbound port at home |
| VPS + reverse proxy | Rent a public box, tunnel home from it | A monthly bill, and Jellyfin open to the whole internet |

Every row needs either an inbound port or a public server. I had a bad feeling about the inbound port.

---

## 🧱 NAT a Chance

My first check: compare the IP from `curl ifconfig.me` with the one a speed test page showed. Same IP. So I'm reachable?

Wrong test. Both show the address my traffic *leaves* from, so they always agree. It's asking two mirrors whether you look fine. The real test is the WAN address on the router's own status page: if it's in `100.64.0.0/10`, or any private range, the ISP has another NAT sitting in front of you.

Mine was. I'm behind CGNAT. Nothing on the internet can open a connection to my house. Not WireGuard, not a port forward, nothing.

The mesh options survive that, because both ends dial out. But when the two ends can't reach each other directly, traffic falls back to a relay, and with CGNAT at home and a friend on mobile data (always behind CGNAT), that isn't the rare case. It's the usual one.

A relay I control means a VPS. A VPS means a monthly bill. For a media server for my friends.

No.

---

## 🍞 Full Bread or No Bread

This is the rule I wrote down that night, and everything after it follows from it:

> Either my friends stream at full quality, or they do not stream. No slow relay, no "it works if you drop the bitrate", no monthly bill.

Full bread, or no bread.

It isn't a capacity problem, which is the annoying part. Two speed tests put my upload between 210 and 300 Mbps, roughly twenty 1080p streams at once, and Quick Sync handles the transcoding. I own a motorway. It just has no on-ramp.

The cleanest full bread is IPv6. No NAT at all: msi gets a public address, WireGuard listens on one UDP port, and DNS publishes only an AAAA record. A friend on IPv4 simply can't connect, so there's no slow fallback, because there's no path for one. The rule enforces itself.

I checked. My connection has no IPv6.

That design went into the someday pile, fully drawn. Which left one question: is there anything free, with no inbound port, no VPS, and fast?

---

## 💸 Same Tunnel, Different Door

Before going around Cloudflare, I priced going through it properly. Cloudflare Stream charges $5 per 1,000 minutes stored. A 200-movie library is about 24,000 minutes, so roughly $120 a month just to sit there, and my friends would watch in Stream's player, not Jellyfin. The other legal route is Enterprise, where the price is "contact sales".

Not homelab money. But reading Cloudflare's own page about video, one detail stood out. The rule is about traffic through a tunnel's **public hostname**. A tunnel can also carry **private network routes**, for Cloudflare's Zero Trust product and its WARP client. That isn't the CDN. That's a VPN, with Cloudflare's network as the relay.

The Zero Trust free plan: $0, up to 50 users.

Same tunnel. Different product. No inbound port, because cloudflared already dials out. No VPS, because Cloudflare's edge is the relay. CGNAT stops mattering entirely.

Is it full bread? That depends on how fast Cloudflare relays a big file from Bengaluru to a friend's phone, and the only honest answer is a test.


---

## 🧩 Past Me Pays Rent

Most of what this needed was already standing. Envoy answers on `10.10.10.1` with a wildcard certificate for `*.lab`: one address and one certificate for every app in the lab, which I considered very neat. The DNS record for `*.lab` is public but points at a private address: anyone can look it up, only someone inside my network can reach it, which is exactly the shape a private route wants. And Jellyfin's route already had this, from the day it moved in:

```yaml
# Direct play is one long response per file; Envoy's default 15s route timeout would cut it.
timeouts:
  request: 0s
```

Past me had already fixed the bug future me was about to hit. That almost never happens, so I'm writing it down.

The whole design is one picture:

```mermaid
flowchart LR
  F["Friend's phone<br/>Cloudflare One client"] -->|WARP| E[Cloudflare edge]
  E -->|"private route 10.10.10.1/32"| T[tunnel homelab]
  T --> C[cloudflared in the cluster]
  C --> V["Envoy 10.10.10.1:443"]
  V -->|jellyfin.lab.sanskararora.in| J[Jellyfin on msi]
```

---

## 🧑‍💻 Zero Trust, Some Assembly Required

Cloudflare is in Pulumi now, so this goes into Pulumi too. One new setting:

```yaml
lab-cloudflare:privateNetworks:
  - cidr: 10.10.10.1/32
    comment: Envoy gateway (*.lab apps incl. Jellyfin), for enrolled WARP devices
```

From that, the [program](https://github.com/snskArora/lab/blob/705c07b4c64be0abb3b0efa89abf8b6b162c25ca/infrastructure/iac/cloudflare/__main__.py) creates the route and sets the device profile's split tunnel to carry only that one address. On a friend's phone, WARP handles traffic for `10.10.10.1` and nothing else. Their Instagram never touches my tunnel.

Who may enroll is a list of email addresses. My repo is public. Those two facts don't mix, so the list lives in a gitignored `users.yaml` with a role per person, and the program turns it into a one-time PIN login and three firewall rules:

| Rule | Who | What |
| --- | --- | --- |
| allow | admins | every private route, any port |
| allow | everyone | the shared routes, port 443 only |
| block | everyone | everything else on the routed addresses |

The split tunnel only decides what goes into the tunnel. The rules decide what's allowed out the other end. And if `users.yaml` is missing, the program stops. It doesn't read that as "zero users", which is exactly what a run from a fresh clone would otherwise announce, right before removing everyone.

Then the plan:

```plaintext
Resources:
    + 10 to create
    17 unchanged
```

My checklist said 11. I counted my own list again: ten items, and I'd typed eleven. Episode 14 taught me to read the plan. This one taught me the plan reads me back.

One more entry, because if my friends get Jellyfin, the admin gets the cluster: `10.10.1.10/32`, the API server, marked admin-only. One route created, three rules updated, nothing on the users' side moved.


---

## 🚪 Open House

After the plan applied, I went back over what a friend can actually reach. The user rule says: `10.10.10.1`, port 443.

`10.10.10.1:443` is Envoy. Envoy serves Jellyfin. Envoy also serves Grafana, and every other `*.lab` app, because they all share one IP and one certificate. That was the entire point of Episode 13. Very neat.

So for one night, my friends' "Jellyfin access" was "every login page in my lab". I'd handed out tickets to one screen and they worked on the whole multiplex. Grafana still asks for a password, so nothing leaked. But "it still has a password" is not a security model.

The fix is one selector. Cloudflare's network rules can match the **SNI**: the hostname a client announces at the very start of a TLS connection, before any encryption kicks in.

```yaml
lab-cloudflare:userHosts:
  - jellyfin.lab.sanskararora.in
```

And the user rule becomes:

```plaintext
net.dst.ip in {10.10.10.1/32} and net.dst.port == 443 and net.sni.host in {"jellyfin.lab.sanskararora.in"}
```

Grafana's hostname doesn't match, so it falls through to the block rule. The program also refuses a `userHosts` with a wildcard in it, because a wildcard there would quietly reopen the door I'd just closed.

The test is boring, which is the point: enrolled as a user, Jellyfin loads and Grafana times out.


---

## 🧠 What This Taught Me

- **Read the terms before you route.** The tunnel could carry video. That doesn't make it allowed to.
- **`ifconfig.me` and a speed test can never disagree.** CGNAT shows up on the router's WAN page, not on a website.
- **Write the constraint down.** "Full bread or no bread" killed three options in one sentence.
- **Same tunnel, different product.** A public hostname is the CDN, a private route is Zero Trust, and the price follows the product, not the cable.
- **One IP serving many apps makes IP rules too coarse.** Match the SNI.

## 🚀 What's Next

The door works. The room behind it is filling up: the T7 is 83% full, and more friends means more requests. So next the library gets more room, with a second SSD, a pool across both, and a new filesystem under all of it. That's [[🧈 Episode 16 - Butter Late Than Never|Episode 16]].

And yes, alerting is still at the top of the backlog. It's getting comfortable up there.

## 💬 Final Thoughts

The answer to "can we watch from our place?" turned out to be a VPN I don't run, a relay I don't pay for, and a firewall written in YAML. The part I'm proudest of is the night after, when I asked what a friend could actually reach and didn't like the answer. Nothing broke. Nothing had to.

This list started as popcorn and ended up holding a compiler cage, so it retires here. One last time, the way it was meant to be, one word per episode:

A gauntlet 🧤, stitches 🧵, sage 🌿, tea 🫖, black coffee ☕, sauce 🥫, a spare key 🗝️, flowers 💐, carrots 🥕, a name tag 🏷️, a box 📦, pie 🥧, a houseplant 🪴, an umbrella ☂️, and full bread 🍞.

Six of those are groceries. Episode 1 did call this a culinary disaster.
