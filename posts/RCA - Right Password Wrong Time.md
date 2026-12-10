#rca #homelab #raspberrypi #networking #linux

Hey all 👋

My Raspberry Pi lost its internet connection and then sat there for 33 hours. Fully powered. Fully healthy. Holding the correct WiFi password the entire time. Doing absolutely nothing about it.

When I finally showed up and told it to connect, it connected in under 3 seconds, without asking me for anything. Which is the worst kind of fix, because now I have a working system and zero explanation.

I had five suspects. All five were innocent. The actual culprit was a password dialog that popped up on a machine with no screen, no keyboard and nobody home.

This is the RCA.

---

## 📋 Incident Summary

> [!summary] TL;DR
> - **What:** the Raspberry Pi that acts as my homelab's gateway had no WiFi for about 33 hours, so the whole lab had no internet.
> - **When:** Dec 9, ~12:53 to Dec 10, 21:51.
> - **Trigger:** a power blip restarted the Pi and the router together. The Pi booted first, and the router rejected its very first WiFi handshake.
> - **Root cause:** NetworkManager treated that one failed handshake as a wrong password, asked for a new one, found nobody to ask on a headless Pi, and stopped trying. Forever.
> - **Impact:** everything behind the gateway lost its uplink. I found out when my notes site showed a Cloudflare tunnel error.
> - **Fix:** a cron watchdog that retries the connection every 5 minutes if `wlan0` is sitting disconnected.

---

## 🕐 Timeline

| Time                         | What happened                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Dec 9, ~12:52                | Power blip. Pi and router both restart. The Pi finishes booting first.                                     |
| Dec 9, 12:53:02              | First WiFi attempt of the boot. The Pi associates with the router.                                         |
| Dec 9, 12:53:03              | Router rejects the handshake with reason 23. NetworkManager asks for a new key, finds no agent, gives up.  |
| Dec 9 12:53 to Dec 10 21:51  | `wlan0` sits in "disconnected". Nothing retries. About 33 hours.                                           |
| Dec 10, evening              | I open my notes site and get a tunnel error.                                                               |
| Dec 10, 21:51:11             | I run `nmcli`. The block lifts the instant the command registers.                                          |
| Dec 10, 21:51:14             | Connected, with the same key it had all along.                                                             |

One caveat on the early rows: a Pi 4 has no real-time clock, so boot-time timestamps are approximate until it syncs over the network. Which, on this particular boot, took a while.

---

## 🧭 The Setup

For anyone new here: my homelab sits on its own wired network, and a Raspberry Pi 4 (hostname `gw`) is the gateway for it.

- `wlan0` connects to my home router over 5 GHz WiFi. This is the lab's only way out to the internet.
- `eth0` connects to a switch, and the lab machines hang off that switch.
- The Pi is headless. No monitor, no keyboard, no desktop session. Remember this. It becomes the whole plot.

So when the Pi loses WiFi, the Pi is not the only thing offline. Everything behind it loses its uplink too, including the Cloudflare tunnel that serves my sites.

---

## 🕵️ The Investigation: Five Suspects

### 1. Power, driver, or WiFi power save

Pis are famous for flaky WiFi when the power supply sags, and I have been personally victimised by WiFi power save before.

```bash
$ vcgencmd get_throttled
throttled=0x0

$ iw dev wlan0 get power_save
Power save: off

$ dmesg | grep brcmfmac
brcmfmac: brcmf_c_preinit_dcmds: Firmware: BCM4345/6 wl0: Aug 29 2023 ...
```

No under-voltage, power save off, driver and firmware loaded cleanly.

**Verdict:** innocent.

### 2. Wrong password

The logs were very sure about this one:

```plaintext
wlan0: WPA: 4-Way Handshake failed - pre-shared key may be incorrect
wlan0: CTRL-EVENT-SSID-TEMP-DISABLED id=0 ssid="serve" auth_failures=2 duration=20 reason=WRONG_KEY
```

I had already tested it by accident. The reconnect on Dec 10 used the exact same stored key, and NetworkManager said so itself:

```plaintext
connection 'netplan-wlan0-serve' has security, and secrets exist.  No new secrets needed.
...
Activation: successful, device activated.
```

**Verdict:** innocent. The key was right on Dec 9 and right on Dec 10. Something else rejected it.

### 3. DFS radar

My SSID is hidden and locked to 5 GHz. Some 5 GHz channels (52 to 64 and 100 to 144) are shared with radar, and a router on those channels must vacate within seconds if it detects any. That is DFS, Dynamic Frequency Selection, and combined with a hidden SSID it makes reconnects slow and unreliable.

My router is pinned to channel 48, and the log agrees:

```plaintext
wlan0: Trying to associate with e2:3a:xx:xx:xx:xx (SSID='serve' freq=5240 MHz)
```

5240 MHz is channel 48, which is outside the DFS range.

**Verdict:** innocent. Good theory, wrong house.

### 4. A bad roam

The connection profile has `bgscan simple:30:-65:300`: scan for a better access point when signal drops below -65 dBm. If another AP was broadcasting the same SSID, a failed roam would look a lot like this.

I do not have a mesh, and my extender broadcasts a different SSID. There is nothing to roam to.

**Verdict:** innocent.

### 5. A mid-session drop

Up to here I was assuming the Pi had been happily connected and then got kicked off. So I pulled the log from before the failure to see what did the kicking.

```plaintext
Dec 09 12:52:42 gw systemd[1]: Starting NetworkManager.service - Network Manager...
Dec 09 12:52:43 gw NetworkManager[639]: NetworkManager (version 1.52.1) is starting...
Dec 09 12:52:54 gw NetworkManager[639]: manager: startup complete
Dec 09 12:53:02 gw NetworkManager[639]: policy: auto-activating connection 'netplan-wlan0-serve'
```

NetworkManager was not reconnecting. It was starting. The Pi had just booted.

**Verdict:** innocent, and the question changed. This was never "why did the Pi drop off WiFi". It was "why did the Pi fail to join WiFi at boot, and why did it never try again".

---

## 💡 Root Cause

Two parts. The second one is the real villain.

### Part 1: The router said no (once)

Here is the first and only WiFi attempt of that boot, from `wpa_supplicant`:

```plaintext
12:53:02 wlan0: Trying to associate with e2:3a:xx:xx:xx:xx (SSID='serve' freq=5240 MHz)
12:53:03 wlan0: Associated with e2:3a:xx:xx:xx:xx
12:53:03 wlan0: CTRL-EVENT-DISCONNECTED bssid=e2:3a:xx:xx:xx:xx reason=23
```

Three things in that last line:

- There is no `locally_generated=1`, so the **router** ended it, not the Pi.
- `reason=23` is "802.1X authentication failed". The router's own authenticator rejected the handshake.
- It happened in the same second as the association. An instant refusal, not a timeout, not a weak signal.

So why was the Pi booting at lunchtime on a Wednesday? The power blip. The Pi and the router both restarted, the Pi boots faster, and it came up, saw the router's radio already broadcasting, and knocked while the router was still putting its trousers on.

> [!note] The part I cannot prove
> I know there was a power blip, I know the Pi booted, and I know the router rejected a correct key in the same second it accepted the association. "The router's authenticator had not finished starting" fits all three, but it is an inference. I have no router-side log that says so.

### Part 2: NetworkManager took it personally

`wpa_supplicant` handled the rejection sensibly. It disabled the network for 10 seconds, then 20, and was going to retry.

NetworkManager had other plans:

```plaintext
device (wlan0): Activation: (wifi) disconnected during association, asking for new key
device (wlan0): no secrets: No agents were available for this request.
device (wlan0): state change: need-auth -> failed (reason 'no-secrets')
Activation: failed for connection 'netplan-wlan0-serve'
```

Translated:

1. NetworkManager sees a failed 4-way handshake and assumes the password is wrong.
2. It asks for a new password. On a desktop, this is the popup you get.
3. The Pi is headless. There is no agent to show a popup, and nobody to type in it.
4. The connection fails with `no-secrets`, and NetworkManager **blocks autoconnect for that profile**. It will not try again on its own.

That is how one rejection at 12:53 turned into 33 hours. The Pi was waiting for someone to answer a password dialog that did not exist.

The proof is in what ended it. On Dec 10, the instant my `nmcli` command showed up, before it had actually done anything:

```plaintext
Dec 10 21:51:11 agent-manager: agent[...nmcli-connect/1000]: agent registered
Dec 10 21:51:11 policy: auto-activating connection 'netplan-wlan0-serve'
Dec 10 21:51:13 Connected to wireless network "serve"
```

An agent registered, the block lifted, and it connected with the key it already had. I did not fix anything. I just walked into the room.

---

## 🛡️ The Fix I Shipped: a Five-Minute Watchdog

Retry settings like `autoconnect-retries` do not cover the `no-secrets` block, so the dependable fix on a headless box is a tiny watchdog that does what I did by hand:

```bash
sudo tee /etc/cron.d/wifi-watchdog >/dev/null <<'EOF'
*/5 * * * * root nmcli -t -f GENERAL.STATE dev show wlan0 | grep -q ':30 ' && nmcli con up netplan-wlan0-serve
EOF
```

- `*/5 * * * *`: every 5 minutes.
- `root`: run as root, so `nmcli` has permission and needs no prompt.
- `nmcli -t -f GENERAL.STATE dev show wlan0`: print the interface state, for example `GENERAL.STATE:100 (connected)`.
- `grep -q ':30 '`: succeed only on state 30, "disconnected", the idle state the Pi was stuck in.
- `&& nmcli con up ...`: only then, bring the connection up. If WiFi is connected or mid-connection, nothing happens.

Any file dropped into `/etc/cron.d/` is picked up by cron as a schedule, so there is nothing else to enable. `systemctl is-active cron` says `active`, and that is the whole deployment.

> [!warning] Confession
> My first version ran hourly, "to save compute". The check is one `nmcli` call and one `grep`. I was proposing to save a few milliseconds of CPU per hour in exchange for up to 60 minutes of downtime. It runs every 5 minutes now.

---

## ✅ What Went Well

- **Nothing broke, it just stopped.** No data lost, no config damaged. The moment WiFi came back, so did everything behind it.
- **The current boot's logs were enough.** `journalctl -u NetworkManager` and `journalctl -u wpa_supplicant` held the entire story, down to the reason code.
- **"It just connected" was evidence, not luck.** A fix that works without asking for the password is a very loud hint that the password was never the problem.

## ❌ What Went Badly

- **33 hours before anyone noticed.** I found out by opening a website. Nothing told me the gateway was offline.
- **Three suspects spent on the wrong question.** I investigated "what knocked it off WiFi" before checking whether it had ever been on WiFi that boot.
- **The previous boot's logs were gone.** Raspberry Pi OS keeps the journal in RAM by default, and `last` is not even installed:

```plaintext
$ journalctl -b -1
Specifying boot ID or boot offset has no effect, no persistent journal was found.

$ last -x
-bash: last: command not found
```

---

## 🔧 Action Items

| #   | Action                                                                                              | Status     |
| --- | --------------------------------------------------------------------------------------------------- | ---------- |
| 1   | Cron watchdog: retry WiFi every 5 minutes when `wlan0` is disconnected                              | ✅ done    |
| 2   | Persistent journald, capped at 100M, so the next mystery reboot leaves a body                       | 🟡 to do   |
| 3   | `chmod 600` the netplan file. It holds the WiFi key and the logs keep complaining it is world-readable | 🟡 to do   |
| 4   | Align the WiFi region. The router advertises US, the Pi is set to IN. Harmless on channel 48, still wrong | 🟡 to do   |
| 5   | Alert when the gateway loses its uplink, so I am not the monitoring system                          | 🟡 to do   |

Item 2 is three commands:

```bash
sudo mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=100M\n' | \
  sudo tee /etc/systemd/journald.conf.d/50-persistent.conf
sudo systemctl restart systemd-journald
```

---

## 🧠 What This Taught Me

- **"Wrong key" does not always mean the key is wrong.** It means the handshake failed. The router can fail it for its own reasons.
- **Headless machines inherit desktop assumptions.** NetworkManager's answer to an auth failure is to ask a human. If there is no human, it waits forever, politely.
- **Ask "drop or boot?" first.** Compare the Pi's uptime with the router's before touching anything. Matching uptimes point at a power blip in ten seconds.
- **Logs in RAM are logs you do not have.** Volatile journald is kind to SD cards and useless for post-mortems.
- **A fix that works without an explanation is a clue.** Do not close the ticket. That is where the ticket starts.

## 📋 Quick Reference (For Skimmers)

| Question                                    | Command                                                           |
| ------------------------------------------- | ----------------------------------------------------------------- |
| Is the interface up and connected?          | `nmcli dev status`                                                |
| Is the radio blocked?                       | `rfkill list`                                                     |
| Is it a power problem?                      | `vcgencmd get_throttled` (anything other than `0x0`)              |
| Is WiFi power save on?                      | `iw dev wlan0 get power_save`                                     |
| Did the driver load cleanly?                | `dmesg \| grep -i brcmfmac`                                       |
| Why did the connection fail?                | `journalctl -b -u NetworkManager --no-pager`                      |
| Who ended it, and with what reason code?    | `journalctl -b -u wpa_supplicant --no-pager`                      |
| Was it a drop or a boot?                    | `uptime`, then compare with the router's uptime                   |
| Do I have logs from before the reboot?      | `journalctl --list-boots`                                         |
| Bring it back by hand                       | `sudo nmcli con up <connection-name>`                             |
| Is the watchdog installed and cron running? | `cat /etc/cron.d/wifi-watchdog && systemctl is-active cron`       |

## 💬 Final Thoughts

The Pi did not crash, hang, overheat or forget its password. It asked a question into an empty room and then waited a day and a half for the answer, because nobody had told it that nobody was coming.

The router, for the record, maintains that it did nothing wrong. The router always maintains that.

Stay tuned. Popcorn 🍿, coffee ☕, and a cron job that knocks every five minutes 📡.
