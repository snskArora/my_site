#networking #wifi #homelab #ssh #raspberrypi #haulpass


Hey all 👋

On Tuesday night I decided that the best feature of my own software did not work.

haulpass is the tool I built to get films onto my media server, with proof of arrival, and it sends over several parallel streams at once. I had just run two hauls back to back. Four streams: 8.6 GiB in 20 minutes 51 seconds. Eight streams: 1.8 GiB in 4 minutes 17. Do the division, and both come out at about 7 MiB/s.

I had doubled the sails and the boat hadn't noticed. So I did what anyone does with a tool they specified themselves. I blamed the tool.

Let's check the rigging.

---

## 🧵 The Rigging Was Fine

My exact report:

> I suspect there is something wrong with the streams because the transfer speed is still same as a single stream over sftp fuse mount earlier and even increasing the streams from 4 to 8 didn't help


The defence had three exhibits. The code: a big file is cut into 16 MiB chunks, and the chunks go out over every stream at once, so even a single film uses all eight. A measurement from earlier, against an SSH server on my own desktop: 44 MiB/s with one stream, 122 with eight. And the clue I had supplied myself, without hearing it:

> sftp on one stream already gets the same speed, which is what a full link looks like. More streams only help when each connection is limited separately; here the total is limited.

If a single-lane bridge is already full, opening seven more toll booths at its entrance moves nobody any faster.

There was a fourth exhibit, and I had been shown it that same afternoon. On my desktop, disk to disk, haulpass had moved 8.3 GiB in 89 seconds. To `msi`, the media server, it had needed 10 minutes 43 seconds for 5.1 GiB. The agent had said then that this was the pace of the path, not of the tool. I had read that and gone on to suspect the tool anyway.

---

## 🗺️ The Scenic Route

So what does lie between them?

```plaintext
sunny --Wi-Fi--> Archer AX10 --Wi-Fi--> Raspberry Pi (wlan0) --cable--> msi
```

`sunny` is my desktop, on Wi-Fi. The Archer AX10 is the house router. The lab sits behind a Raspberry Pi 4 that acts as its gateway, and the Pi reaches the house over its own built-in Wi-Fi. Only the last stretch, from the Pi to `msi`, is a cable.

There is a better road. Early in the project I had told the agent that I sometimes reach `msi` over 10 Gbit Ethernet through a switch, sometimes over this Wi-Fi route, and sometimes from outside the house altogether. That Tuesday evening I was on the second of the three.

On this route, every byte of every film crosses the same patch of air twice: once from my desk to the router, and once from the router to the Pi. The two hops share a channel and have to take turns.

That gave the agent its first theory: the Pi's small built-in radio is the choke point. It asked me for the Pi's link rate.

---

## 📻 The Radio Has an Alibi

```plaintext
rpi@gw:~ $ iw dev wlan0 link | grep -i bitrate
        rx bitrate: 325.0 MBit/s
        tx bitrate: 351.0 MBit/s
```

325 megabits a second. My hauls were getting about 56 megabits. The reply:

> That rate is higher than I expected, so the Pi's link speed alone does not explain 56 Mbit/s.

My desktop's own link reported 576 to 720 Mbit/s, so the first hop had an alibi too. Two radios, both claiming hundreds of megabits, joined by something with the throughput of a zebra crossing.

A link rate is what two radios have agreed they could manage on a good day. It's a speed limit sign. The agent's rule of thumb was that about half of it really gets through, less on a Pi's built-in radio, and less again when two hops share the air. So 56 was "plausible for that setup", and it flagged its own sentence at once: "that is an estimate, not a measurement".

So we measured.

---

## 0️⃣ Send Nothing, Three Times

The test is one line: pour zeros into SSH and throw them away at the far end.

```bash
dd if=/dev/zero bs=1M count=300 status=progress | ssh msi@msi 'cat > /dev/null'
```

No file is read, none is written, and haulpass isn't involved. Whatever speed comes out belongs to the network and to SSH. Run it over three stretches of the route, and the route confesses.

| Stretch | What it crosses | Speed |
| --- | --- | --- |
| `sunny` to `msi` | both Wi-Fi hops and the cable | 5.0 MB/s |
| `sunny` to the Pi | both Wi-Fi hops, no cable | 5.3 MB/s |
| the Pi to `msi` | the cable alone | 96 to 103 MB/s |

Everything that touches Wi-Fi: five. The cable: a hundred.

> The cable side has about twenty times the headroom, so everything is lost on Wi-Fi.

One number is missing from that table, and it's my favourite. The first run from the Pi to `msi` reported 16.2 MB/s, a figure that fits no theory at all. The stopwatch had been running while I answered a host key question with "yes" and typed a password twice. The benchmark had measured me.

And the streams? A single SSH connection got 5.0 MB/s through that path, which is about 4.8 MiB/s. My hauls had been getting 5.6 to 7 MiB/s. They had been pulling harder than plain SSH all along, and the verdict on them was short:

> They cannot add capacity the Wi-Fi path does not have.

The sails were fine. There was no wind.

---

## ⚓ Where, Not Why

That is where the certainty ends. Five megabytes a second is about 42 Mbit/s, which is poor for two links rated at 350 and 700. One of the two hops is doing far worse than its rate suggests, and "the tests so far do not say which".

The cheap suspect was power saving on the Pi's radio, which is a one-line check:

```bash
iw dev wlan0 get power_save
```

It was off already. So the cheap suspect had an alibi as well, which in this post makes three.

That left hardware, and the agent had two versions of it. For big hauls: plug my desktop into the lab switch with a cable, and skip both Wi-Fi hops. For good: give the Pi a wired uplink to the router through a USB 3 Ethernet adapter, since its one built-in port already faces the lab.

For haulpass itself the advice was one line: set the streams back to four, because eight gain nothing on this path. The profile I use today says five.

A third remedy turned up the next afternoon, and it was my idea.

---

## 📦 The Box That Stayed in Its Box

The idea: retire the Pi as the lab's Wi-Fi receiver and let a TP-Link AC750 catch the signal instead, with its Ethernet port plugged into the lab switch.

> Probably a little, but not much, and it would mean reworking the lab's routing.

"AC750" means 433 Mbit/s on 5 GHz with a single antenna stream, which is the same class of radio as the one in the Pi. By the agent's account most AC750 models have 100 Mbit Ethernet ports, and that caps everything at about 11 MB/s whatever the radio does. The double hop through the same air stays exactly where it is. Best case, by the agent's estimate and not by any measurement: roughly double, about 10 MB/s, against the hundred that a cable had just shown me.

And the Pi is not only a receiver. It routes and NATs the whole lab network and runs dnsmasq for it. Swapping it for a bridge means rebuilding all of that somewhere else, to go from slow to slightly less slow.


The AC750 has still never been plugged in.

---

## 🔌 Twenty Times, Delivered

In the end I took the first of the agent's two remedies, the one that needs no cleverness at all: I connected my desktop to the lab switch with an Ethernet cable. Two mornings after the zeros, the same tool sent the same server this:

```plaintext
haul 1 done: 401 stamped, 0 skipped in 25:36, 160.0 GiB sent as 160.0 GiB over 5 stream(s)
```

That is about 107 MiB/s. The Wi-Fi hauls at the top of this post managed about 7. The agent had said a cable would get me "close to the 100 MB/s the cable side showed", and "about twenty times the headroom" turned out to be a fair forecast.

The queue that morning was eight hauls and 522.7 GiB, and it finished in an hour and twenty-eight minutes. At Wi-Fi pace it would have taken most of a day.

---

## 🧠 What This Taught Me

- **A link rate is a speed limit sign, not a speedometer.** Radios rated at 325 and 700 Mbit/s delivered about 42 between them.
- **More streams help when each connection is the limit, not when the road is.** 44 to 122 MiB/s on one machine, 5.0 to about 7 across my house.
- **Measure with zeros, one stretch at a time, before blaming the tool.** Three `dd` pipes took the disks and my own code out of the question, and put the blame on the air.
- **When the radio is the limit, run a cable.** About 7 MiB/s became about 107.
- **Keep your typing out of your benchmark.**

## 📋 Quick Reference (For Skimmers)

| Purpose | Command |
| --- | --- |
| Raw SSH throughput to a host, no disks involved | `dd if=/dev/zero bs=1M count=300 status=progress \| ssh user@host 'cat > /dev/null'` |
| Wi-Fi link rate | `iw dev wlan0 link \| grep -i bitrate` |
| Is Wi-Fi power saving on | `iw dev wlan0 get power_save` |
| Turn it off until the next reboot | `sudo iw dev wlan0 set power_save off` |

## 🚀 What's Next

With the speed question parked, the next job was paperwork: moving the library's whole ledger from one hash to another, about sixty thousand lines of it, as one long job on the server. The connection dropped partway through, and the tool was extremely polite about it.

## 💬 Final Thoughts

I accused eight streams of doing nothing. They were the only link in the chain doing more than asked: plain SSH got five megabytes a second out of that air, and the streams found six or seven. The guilty party is still somewhere in the air of my own house, and it never confessed. I stopped interrogating it and ran a cable.
