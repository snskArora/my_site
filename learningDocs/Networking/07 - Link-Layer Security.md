#networking #l2 #security

# Link-Layer Security

> [!abstract] What you will learn
> - What an attacker on the same link can do, and which of those attacks TLS does not stop.
> - How 802.1X, EAP and RADIUS decide who may use a port, and why that decision alone protects no frames.
> - The MACsec frame, byte by byte: SecTAG, packet number, nonce, replay window and integrity value.
> - How MKA agrees on MACsec keys and replaces them without losing traffic.
> - How WPA2 and WPA3 derive keys, and what KRACK, Dragonblood and FragAttacks taught by breaking them.
> - What each protection costs in bytes, in MTU and in key lifetime at 10, 100 and 400 Gbit/s.
> - How to choose between protecting each hop and protecting end to end, and when to do both.

## Summary

Ethernet and Wi-Fi were built on trust. A plain Ethernet frame carries no proof of who sent it. Anyone who can reach the link can read, forge, replay or drop frames. Link-layer security closes that gap for one hop.

It has three separate jobs, and most confusion comes from mixing them up:

| Job | Question answered | Wired | Wi-Fi |
| --- | --- | --- | --- |
| Admission | May this device use the link? | 802.1X with EAP | 802.1X with EAP, or a password (pre-shared key or SAE), or nobody asks (open, OWE) |
| Key agreement | Which keys protect this session? | MKA | 4-way handshake |
| Frame protection | Is this frame genuine, fresh and private? | MACsec | CCMP or GCMP |

Four points carry the rest of the file:

1. **Admission without frame protection is weak.** Classic wired 802.1X opens a port and then trusts whatever arrives with the right MAC address.
2. **The nonce is the packet number.** MACsec and Wi-Fi both build the cipher's nonce from a counter in the frame. So the state machine that installs keys and resets counters is part of the cryptography. KRACK attacked that state machine, not the cipher.
3. **Link protection ends at every hop.** Each switch or access point decrypts, sees the plaintext, and encrypts again. It complements end-to-end protection and does not replace it.
4. **The price is small but real.** MACsec adds up to 32 bytes per frame, and a 32-bit packet number can run out in under a minute at 100 Gbit/s.

CCMP and GCMP are the two modern Wi-Fi ciphers, both built on AES. The cipher rules used here (authenticated encryption, nonces, replay windows, key derivation) are explained in [[30 - Cryptography for Protocol Designers]]. The Wi-Fi link itself is in [[06 - Wi-Fi and Cellular Links]], and Ethernet framing is in [[03 - Ethernet Frames and MAC Addressing]].

> [!info] What this file is based on
> The IEEE 802.1X, 802.1AE and 802.11 texts were not read, because they are not freely available. Their behaviour is taken from RFCs, from public notes by a main contributor to the IEEE 802.1 security work, from Linux v7.4, and from hostapd and wpa_supplicant 2.12.2. Sources lists each one.

## The threat model

The usual assumption for MACsec is simple: an attacker on the LAN can copy, modify, remove and add frames at will (Seaman, 2014, section 2.1). RFC 3748 section 7.1 makes a similar list for the authentication exchange, and adds offline password guessing and forcing a weaker method.

| Attack on the link | Example | Does TLS on top stop it? |
| --- | --- | --- |
| Read frames | A tap on a cable between buildings, a radio in the car park | Contents yes. Addresses, sizes, timing and unencrypted protocols no |
| Forge frames | False ARP or Router Advertisement messages, see [[05 - ARP and Neighbor Discovery]] | Data stays safe, but traffic can be diverted or stopped |
| Replay frames | Repeating an old control message to make state flap | No, for the link's own protocols |
| Join without permission | Plugging into a wall socket | No |
| Impersonate the network | A false access point with a familiar name | Data stays safe if certificates are checked |
| Deny service | Jamming, cutting the cable | No, and link security cannot stop it either |

The second and third rows are the best argument for link security. ARP, DHCP, spanning tree and LLDP (Link Layer Discovery Protocol, which announces neighbours) run outside any TLS session. MACsec aims to spare each of those protocols from inventing its own defence (Seaman, 2014, section 2.2). It does not make an attacked LAN usable. It keeps the damage local.

## Port-based access control: 802.1X

802.1X controls a **port**: a switch socket, or a virtual port for each Wi-Fi client. Until the device has authenticated, the port passes only authentication traffic. Three roles take part:

| Role | Usually | Speaks |
| --- | --- | --- |
| Supplicant (EAP calls it the *peer*) | Laptop, phone, server | EAPOL on the link |
| Authenticator (RADIUS calls it the *NAS*, network access server) | Switch or access point | EAPOL on one side, RADIUS on the other |
| Authentication server | RADIUS server | RADIUS, and the EAP method itself |

**EAP** (Extensible Authentication Protocol, RFC 3748) is a framework that carries authentication methods. **EAPOL** (EAP over LAN) puts EAP directly in Ethernet frames, with EtherType 0x888E. **RADIUS** (Remote Authentication Dial In User Service, RFC 2865) carries the same EAP packets over IP to the server.

The key design choice is that the authenticator passes EAP through without understanding the method. A new method needs changes only in the device and in the server, not in every switch (RFC 3748 section 1).

```mermaid
sequenceDiagram
  participant S as Supplicant
  participant A as "Authenticator (switch or AP)"
  participant R as "RADIUS server"
  S->>A: "EAPOL-Start"
  A->>S: "EAP-Request/Identity"
  S->>A: "EAP-Response/Identity"
  A->>R: "Access-Request (EAP-Message)"
  R->>A: "Access-Challenge (EAP-Request, method)"
  A->>S: "EAP-Request (method)"
  Note over S,R: "Repeats until the method finishes"
  R->>A: "Access-Accept (EAP-Success, keys, VLAN)"
  A->>S: "EAP-Success"
  Note over S,A: "Port opens, or key agreement starts"
```

### EAPOL frames

| Field | Bits | Meaning |
| --- | --- | --- |
| Protocol version | 8 | 1, 2 or 3, by edition of the standard. MACsec needs 3 (`wpa_supplicant.conf`) |
| Packet type | 8 | 0 EAP packet, 1 Start, 2 Logoff, 3 Key, 5 MKA |
| Body length | 16 | Bytes that follow |

On wired links the usual destination is the group address `01:80:C2:00:00:03`. A bridge does not normally forward it, so the exchange stays on one link. Start and Logoff are neither authenticated nor integrity protected (RFC 3748 section 7.12), so anyone on the link can forge them.

### EAP packets

| Field | Bits | Meaning (RFC 3748 section 4) |
| --- | --- | --- |
| Code | 8 | 1 Request, 2 Response, 3 Success, 4 Failure |
| Identifier | 8 | Matches a Response to its Request |
| Length | 16 | Whole EAP packet, header included |
| Type | 8 | Only in Request and Response: 1 Identity, 3 Nak, 13 EAP-TLS, and so on |

EAP is **lock-step**: one request, one response, and only then the next request. The authenticator retransmits, so the lower layer may lose packets. It must not reorder them (section 3.1). EAP itself has no fragmentation. Methods can assume that packets of 1020 bytes fit, and must split anything larger themselves.

### Methods

| Method (type) | How it authenticates | Point to remember |
| --- | --- | --- |
| EAP-TLS (13) | Certificates on both sides, in a TLS handshake | RFC 5216, updated for TLS 1.3 by RFC 9190. No password to guess |
| EAP-TTLS (21), PEAP (25) | Server certificate builds a TLS tunnel; the user proves a password inside | Safe only if the device checks the server certificate. TLS 1.3 use is in RFC 9427 |
| TEAP (55) | A tunnel that can run several steps, for example machine and user | RFC 9930 (2026), which replaced RFC 7170 |
| EAP-pwd (52) | Password only, using the Dragonfly exchange | RFC 5931. Shares the Dragonblood problems described below |
| EAP-SIM (18), EAP-AKA' (50) | Keys on a SIM card | RFC 4186, RFC 9048 |

With TLS 1.3, EAP-TLS always provides forward secrecy, which means that a later theft of the certificate key does not expose earlier sessions (RFC 9190 section 2.1.1). It also encrypts the certificates. A client must not send its username in the clear in the identity response. The recommended form is only the realm, such as `@example.com` (section 2.1.8).

A successful method exports a **Master Session Key** (MSK) of at least 64 bytes (RFC 3748 section 7.10). The server gives it to the authenticator. The link keys come from it. This is the bridge between "who are you" and "protect these frames".

> [!warning] A tunnel is only as good as the certificate check
> In EAP-TTLS and PEAP the user's password goes to whoever ends the tunnel. If the device does not verify the server's certificate *and* its name, a false access point can be that endpoint. RFC 9190 section 2.2 warns that with a public CA and no name check, effectively any server is accepted. wpa_supplicant skips verification entirely if no CA is configured. See "Where standards and implementations differ" below.

### RADIUS as the back end

A RADIUS packet has a 20-byte header (code, identifier, length, 16-byte authenticator) followed by attributes in type-length-value form. The largest packet is 4096 bytes (RFC 2865 section 3). An EAP packet is cut into `EAP-Message` attributes of up to 253 bytes of data.

The reply can also carry policy. Three tunnel attributes put the port into a VLAN chosen per user (RFC 3580 section 3.31).

RADIUS protects its replies with an old construction: MD5 over the packet followed by a shared secret. In 2024 the **Blast-RADIUS** research (CVE-2024-3596) showed that an attacker between client and server could turn a reject into an accept, using an MD5 collision computed during the exchange.

EAP traffic was not practically affected, by the authors' own assessment. The reason is a design choice made in 2003. RFC 3579 section 3.2 requires a `Message-Authenticator` attribute, an HMAC-MD5 over the packet, whenever EAP is carried. A keyed HMAC does not fall to the same collision.

| Fix | Status on 2026-12-25 |
| --- | --- |
| Always send and require `Message-Authenticator` | Documented short-term advice of the researchers |
| RADIUS over TLS or DTLS | RFC 6614 and RFC 7360, both Experimental. A Proposed Standard replacement, draft-ietf-radext-radiusdtls-bis-18, is an Internet-Draft in the RFC Editor queue |
| RADIUS/1.1, which removes MD5 inside TLS | RFC 9765, Experimental |

### What 802.1X does not do

After the port opens, wired 802.1X alone checks nothing more. An attacker who puts a small hub or bridge between the real device and the switch can send frames with the device's MAC address. The switch cannot tell the difference.

The Linux bridge shows this clearly. A port set to `locked` drops frames unless the forwarding table maps their source MAC address to that port. A user-space authenticator adds the entry after a successful login (`bridge(8)`). The proof was cryptographic, but the lasting check is a 6-byte value that anyone on the wire can copy.

Weaker still is **MAC authentication bypass** (MAB), used for printers and cameras that cannot run 802.1X. The MAC address is the credential. **Rule of thumb:** treat it as an inventory tool, not as authentication, because the credential is visible in every frame.

Binding the login to every later frame needs keys. On wired links that is MACsec. On Wi-Fi it is built in.

## MACsec

**MACsec** (MAC Security, IEEE 802.1AE) encrypts and authenticates Ethernet frames between stations on one link.

| Term | Meaning |
| --- | --- |
| SecY | The entity in a station that protects and checks frames. In Linux, the `macsec` device |
| CA (connectivity association) | The set of stations that share protection on one LAN |
| SC (secure channel) | One sender's one-way channel to all others in the CA |
| SCI (secure channel identifier) | 8 bytes: the sender's MAC address and a 16-bit port number |
| SA (secure association) | One key period inside an SC, numbered 0 to 3 by the AN (association number) |
| SAK (secure association key) | The AES key used by an SA |

A channel lives long. The associations inside it follow one another, each with a fresh key.

### The frame

```text
| dest MAC | src MAC | SecTAG (8 or 16)       | original EtherType + payload | ICV (16) | FCS |
|<--------- authenticated only -------------->|<--------- encrypted -------->|
```

The original EtherType is inside the protected part. So is a VLAN tag, if the VLAN device sits on top of the MACsec device. Observers see the MAC addresses, the length and the fact that MACsec is in use.

| SecTAG field | Bits | Meaning (Linux v7.4 `include/net/macsec.h`) |
| --- | --- | --- |
| EtherType | 16 | 0x88E5 |
| V | 1 | Version, must be 0 |
| ES | 1 | End station: the SCI can be derived from the source MAC address |
| SC | 1 | The SCI is present in the tag |
| SCB | 1 | Single copy broadcast, used on passive optical networks |
| E | 1 | Payload is encrypted |
| C | 1 | Payload was changed. With AES-GCM, E and C are normally both set or both clear |
| AN | 2 | Which of four SAs, so which key |
| Unused | 2 | Must be 0 |
| SL (short length) | 6 | Length of the secure data if under 48 bytes, else 0 |
| PN | 32 | Packet number |
| SCI | 64 | Optional, only if SC is set |

Three details are worth a designer's attention.

- **SL solves a padding problem.** Ethernet pads short frames to a minimum size. Without a length, the receiver could not find the ICV (integrity check value) at the end of the data. A length is needed only for short frames, so 6 bits are enough.
- **AN allows two keys at once.** The receiver holds the old and the new key and picks by number. No frame is lost during a key change.
- **Version and unused bits are checked strictly.** Linux drops the frame if any is set.

### Nonce and packet number

MACsec uses AES-GCM (AES in Galois/Counter Mode, which encrypts and authenticates in one pass) with a 128 or 256-bit key. GCM needs a 12-byte nonce that never repeats under one key. MACsec builds it without spending extra bytes:

```text
nonce = SCI (8 bytes) || PN (4 bytes)
```

The SCI separates senders that share one SAK. The PN separates frames of one sender. The packet number therefore does two jobs, as nonce and as replay counter.

When the PN is used up, the key must be replaced. Linux refuses to continue: it marks the association inactive and stops transmitting. That is right, because a wrapped counter would repeat nonces.

At high speed 32 bits are too few. The **XPN** suites (extended packet numbering, 802.1AEbw-2013) use a 64-bit counter but still send only the low 32 bits. The receiver infers the upper half from its own state. The nonce becomes the 32-bit short SCI and the 64-bit PN, both XORed with a secret 96-bit salt. ESP does the same with extended sequence numbers (RFC 4303 section 3.4.3), and QUIC truncates packet numbers in a similar way ([[27 - QUIC]]).

### Replay window

The receiver keeps `nextPN`, one more than the highest valid packet number so far. The lowest acceptable number is `nextPN - replayWindow`. Linux checks before decryption, to discard cheaply, and again after it. Only a frame that passed the integrity check moves the window.

This is **not** the sliding window of ESP or WireGuard. There is no record of what arrived inside the window:

| | MACsec | ESP (RFC 4303 section 3.4.3) |
| --- | --- | --- |
| State | One number | One number and a list of received numbers |
| Window 0 | Strict order, no replay possible | Not applicable, at least 32 is required |
| Window N | The last N frames are accepted, *even if repeated* | Late frames are accepted once each |
| Reason (this file's own summary) | A single LAN rarely reorders, and hardware stays simple | IP paths reorder often |

Seaman's note says it directly: frames within the trailing window are accepted, "even if repeated". A complete record, called scoreboarding there, was discussed as an alternative.

> [!warning] Replay protection may be off
> In Linux v7.4 a new `macsec` device has replay protection off and encryption off. It authenticates only. In wpa_supplicant, `macsec_replay_protect` is also 0 by default. Set both explicitly if you depend on them. **Rule of thumb:** use window 0 unless the path really reorders, since example 4 shows what a wider window exposes. Test with `InPktsLate`.

### Validation modes

| Mode | Untagged or invalid frames | Use |
| --- | --- | --- |
| `strict` (Linux default) | Dropped | Normal operation |
| `check` | Counted. Integrity-only and untagged frames are still delivered | Migration |
| `disabled` | Not checked | Testing |

### Key agreement: MKA

**MKA** (MACsec Key Agreement) is part of 802.1X since 2010. It runs in EAPOL frames of type 5.

It starts from a long-lived key, the **CAK** (connectivity association key), with a public name, the **CKN**. The CAK is either configured on both sides or derived from the MSK of an EAP login. From the CAK each side derives one key to authenticate MKA messages (ICK) and one to wrap other keys (KEK).

```mermaid
sequenceDiagram
  participant A as "Station A (priority 16)"
  participant B as "Station B (priority 32)"
  A->>B: "MKA hello: my member ID, message number"
  B->>A: "MKA hello: I hear A"
  Note over A,B: "Each is on the other's live list. A has the lower number, so A is key server"
  A->>B: "Distributed SAK, wrapped with KEK, AN 1"
  Note over B: "Install for receive"
  B->>A: "SAK use: receiving on AN 1"
  Note over A: "Everyone receives: transmit on AN 1"
  A->>B: "SAK use: transmitting on AN 1"
  Note over A,B: "Old key retired after a delay"
```

The order matters: **receive first, transmit second, retire last**. It is a make-before-break key change, coordinated by status bits rather than by clocks.

| Timer or limit in hostap 2.12.2 | Value |
| --- | --- |
| Hello interval | 2 s |
| Peer declared dead after | 6 s |
| Old key kept after a change | 3 s |
| New key requested when the PN passes | 0xC0000000, which is 75% of the space |

MKA messages also report the lowest packet number that a sender considers acceptable. The receiver can move its window forward even when traffic is slow, which limits how long a captured frame stays replayable (Seaman, 2014, section 2.7).

### Linux as the reference

The `macsec` driver creates a device on top of a real one. The plain device still exists beside it, for traffic such as EAPOL. The `ip macsec` commands install keys by hand, but `ip-macsec(8)` calls this suitable mostly for debugging and testing. For real use, wpa_supplicant runs MKA and installs keys. A wpa_supplicant configuration for a static key looks like this:

```text
network={
    key_mgmt=NONE
    eapol_flags=0
    macsec_policy=1
    macsec_replay_protect=1
    macsec_replay_window=0
    mka_cak=<32 or 64 hex digits, from a random generator>
    mka_ckn=<2 to 64 hex digits, not secret>
    mka_priority=16
}
```

Some network cards and PHY chips can do the work in hardware (`offload mac` or `offload phy`).

> [!warning] Hardware offload can lose the plaintext check
> With offload, the card removes the SecTAG and the driver should tell the kernel that a frame really was protected. A comment in `drivers/net/macsec.c` says that for drivers without this signal, the kernel cannot check it, and the reply path may accept a plaintext packet, which "violates the MACsec protocol standard". In v7.4 only the mlx5 driver sets `rx_uses_md_dst`. See "Where standards and implementations differ" below.

### Where MACsec is used

Common places are links between datacentres, between switches, and from a router to a provider (this file's own summary, not a survey). AWS Direct Connect is a public example (page read 2026-12-25). It supports MACsec on dedicated 10, 100 and 400 Gbit/s connections, with a configured CAK only. It requires XPN at 100 and 400 Gbit/s. It offers a `should_encrypt` mode, which falls back to plaintext if negotiation fails and is the default for new MACsec-enabled connections, and a `must_encrypt` mode, which sends nothing instead.

That pair is a general design question: when protection fails, does the link fail open or closed? This file's own summary: fail-open suits migration, but an attacker who can block the negotiation can then also choose plaintext for you.

## Wi-Fi security

A radio link has no cable to guard, so 802.11 protects every data frame of a secured network. The names WPA2 and WPA3 are certification programmes of the Wi-Fi Alliance, which select options from 802.11.

| | WPA2-Personal | WPA3-Personal | WPA2 or WPA3-Enterprise | Enhanced Open (OWE) |
| --- | --- | --- | --- | --- |
| Admission | Shared password | Shared password through SAE | 802.1X and EAP | None |
| Source of the PMK | Password and network name | SAE exchange | MSK from EAP | Diffie-Hellman |
| Offline guessing of the password | Yes, from one captured handshake | No, by design | Depends on the EAP method | No password |
| Forward secrecy | No | Yes | Depends on the EAP method | Yes, if key pairs are fresh |
| Management frame protection | Optional | Required | Optional in WPA2, required in WPA3 | See your equipment |

The **PMK** (pairwise master key) is the 32-byte root for one client and access point. Everything after it is the same for all columns.

### The 4-way handshake

The handshake proves that both sides hold the PMK, without sending it, and creates fresh keys. It runs in EAPOL-Key frames (type 3).

```mermaid
sequenceDiagram
  participant C as "Client (supplicant)"
  participant P as "Access point (authenticator)"
  P->>C: "1: ANonce (no integrity check)"
  Note over C: "Pick SNonce, derive PTK"
  C->>P: "2: SNonce, MIC, chosen security options"
  Note over P: "Derive PTK, check MIC"
  P->>C: "3: ANonce, MIC, offered options, group key (encrypted)"
  C->>P: "4: MIC"
  Note over C,P: "Both install the keys"
```

The session key material is:

```text
PTK = PRF(PMK, "Pairwise key expansion",
          min(MACs) || max(MACs) || min(nonces) || max(nonces))
```

| Part of the PTK | Bytes with WPA2 and CCMP-128 | Use |
| --- | --- | --- |
| KCK | 16 | Integrity of the handshake messages |
| KEK | 16 | Encrypts the group key in message 3 |
| TK | 16 | Encrypts data frames |

Sorting the inputs with `min` and `max` means neither side needs to know who is "first". The MIC (message integrity code) also covers the list of security options, so a forged beacon that hides strong options is detected here.

There is also a **group key** (GTK) for broadcast. Every client holds it, so any member can forge a broadcast frame to the others. The `hostapd.conf` text for `disable_dgaf` names this problem. That option gives each station a random group key and turns off group forwarding.

### Frame protection

| Cipher | Added bytes | Packet number | Nonce |
| --- | --- | --- | --- |
| CCMP-128 | 8 header + 8 MIC = 16 | 48 bits | Flags, transmitter address, packet number |
| GCMP | 8 header + 16 MIC = 24 | 48 bits | Transmitter address, packet number |

The construction matches MACsec: a sender identity plus a counter. Linux mac80211 demands a strictly increasing packet number, and keeps a separate receive counter per priority queue, since priorities overtake each other. That is a cleaner answer to reordering than a wider window.

The 802.11 header is authenticated but with some bits masked out, because retransmission changes them. What is masked matters, as FragAttacks showed.

### WPA3 and SAE

With WPA2-Personal, one captured handshake lets an attacker test passwords offline, as fast as their hardware allows. The PBKDF2 function with 4096 rounds only slows each guess. If the password is found, recorded traffic can also be decrypted.

**SAE** (Simultaneous Authentication of Equals) replaces the first step with a *password-authenticated key exchange*. It is a variant of Dragonfly (RFC 7664):

1. Both sides turn the password into a secret point on an elliptic curve, the *password element*.
2. **Commit**: each sends a scalar and a point, built from random values and the password element.
3. **Confirm**: each proves that it computed the same shared secret.

The result is a fresh, strong PMK. An attacker learns only whether one guess was right, per active exchange (RFC 7664 section 1.2.2). The normal 4-way handshake follows.

Step 1 is the hard part. The original method, *hunting and pecking*, tries counter values until a hash happens to be the x-coordinate of a point. The number of tries depends on the password. The newer method, **hash-to-element** (H2E), computes the point directly. It derives one point per network name and password in advance and then mixes in the two MAC addresses.

### Protected management frames

**PMF** (Protected Management Frames, 802.11w) authenticates frames such as deauthentication. Without it, anyone in range can disconnect a client with a forged frame, for example to capture a new handshake. Linux treats deauthentication, disassociation and most action frames as *robust*, which means they need protection. Beacons are covered separately by an option in newer equipment. WPA3 requires PMF, according to the Wi-Fi Alliance. In hostapd it is off by default (`ieee80211w=0`), so set it.

### OWE: encryption without authentication

**OWE** (Opportunistic Wireless Encryption, RFC 8110) is for open networks. The client and access point exchange Diffie-Hellman public keys in the association frames and feed the result into the 4-way handshake. A passive listener learns nothing. An active attacker can still pose as the access point (section 7). Section 6 says the user should not see a lock icon for such a network. That is honest design: do not advertise a protection you do not give. The IEEE 802.11 group now maintains the protocol (RFC 9672).

A password printed on a café wall is worse than OWE. Everyone who knows it can compute every client's keys from a captured handshake (RFC 8110 section 2).

## Published attacks, by mechanism and fix

| Attack | Mechanism | Fix |
| --- | --- | --- |
| **KRACK**, 2017 (CVE-2017-13077 to 13082, 13084, 13086 to 13088) | Message 3 is retransmitted if message 4 is lost. The client installed the same key again and reset its packet number, so nonces repeated | Never reset counters when the same key is installed again |
| **Dragonblood**, 2019 | Time and cache use while deriving the password element leaked facts about the password. Transition mode and group negotiation allowed downgrades. Costly computation allowed denial of service | Constant-time code, H2E, remembering that a network supports WPA3 |
| **FragAttacks**, 2021 (design flaws CVE-2020-24586, 24587, 24588) | The "this is an aggregate" flag was not authenticated. Fragments decrypted under different keys, or left from an earlier connection, could be joined | Authenticate the flag. Join only fragments of one key. Clear the cache on reconnect |
| **Blast-RADIUS**, 2024 (CVE-2024-3596) | MD5 used as a makeshift integrity check | HMAC on every message, then TLS |

**KRACK in more depth.** The 4-way handshake had been proven secure, and the proof was right. It did not model *when* a key is installed (paper, section 6.6). The specification left a gap, and implementations filled it badly. The impact was worst for GCMP and for TKIP (the older, deprecated Wi-Fi cipher), where frames could also be forged. Linux mac80211 now refuses a key identical to the one in use (`ieee80211_key_identical()`), and wpa_supplicant has its own check. The authors describe both places, the data path and the handshake code, as valid points to fix it.

**Dragonblood in more depth.** The downgrade is instructive. In transition mode one password works for WPA2 and WPA3. The WPA2 handshake does detect that options were hidden. But by then the client has already sent message 2, which is enough to test passwords offline (paper, section 4.1.1). *Detection that comes after the secret has leaked is too late.*

The side channels show how a small design choice spreads. Hunting and pecking needed at least 40 constant-time rounds to hide the number of tries. Those rounds made SAE slow. The slowness made flooding effective: about 70 forged P-256 commits per second overloaded one tested access point (paper, section 4.2.2). hostap published fixes in 2019 and again in 2022.

A later note shows that such defences are easy to get subtly wrong. H2E added a list of rejected groups to detect group downgrades, and hostapd processed it incorrectly until version 2.11 (hostap advisory 2024-2).

> [!tip] What to configure
> **Documented**, from the sources above: use WPA3-only where clients allow it. Give a remaining WPA2 network a *different* password. Turn on the Transition Disable indication once all access points support WPA3. For enterprise networks, configure the CA and the expected server name on every client.

## Link security beside IPsec, PSP and TLS

| | MACsec, Wi-Fi | IPsec ESP, WireGuard | PSP | TLS, QUIC |
| --- | --- | --- | --- | --- |
| Protects between | Two stations on one link | Two hosts or gateways | Two hosts, per connection | Two applications |
| Sees plaintext | Every switch or access point | Gateways | The hosts | The applications, and any proxy that ends TLS |
| Hides from a tap | Everything above the MAC addresses | Inner addresses, in tunnel mode | Payload. IP addresses stay visible | Application data only |
| Protects ARP, DHCP, LLDP | Yes, MACsec. On Wi-Fi, once joined | No | No | No |
| Replay | Lowest acceptable number | Sliding window | None, left to layer 4 | By order (TLS) or packet number (QUIC) |
| Key state at the receiver | Per neighbour | Per peer | Constant, keys derived from the header | Per connection |
| Needs changes in | The link's two ends | Hosts or gateways | Hosts and network cards | Applications |

**PSP** (PSP Security Protocol, published by Google) deserves a word because it makes the opposite choice to MACsec about state. A receiver network card holds a secret device key (two at a time, so that they can be rotated). It derives each connection's key from that and from a 32-bit identifier in the packet. The card stores nothing per connection. PSP encrypts inside UDP (destination port 1000), and leaves replay protection to TCP. Linux v7.4 supports it for TCP sockets, only with capable hardware (`Documentation/networking/psp.rst`).

ESP and WireGuard are in [[16 - Tunnels and Overlays]], and TLS is in [[31 - TLS 1.3, Certificates and DTLS]].

## Worked examples

> [!info] Illustrative
> The frames were built offline with scapy and a short AES-GCM routine, which was first checked against a published GCM test vector. The ciphertext and ICV of example 1 were then recomputed with the AES-128-GCM of OpenSSL 3.5 and match byte for byte. Addresses and keys are for documentation. Nothing was sent or captured. Times are calculated, not measured.

### 1. A MACsec frame, byte by byte

Station `02:00:00:00:00:0a` sends a UDP datagram with the payload `HELLO` from 192.0.2.10 to 192.0.2.20. Before protection, the frame has 47 bytes without padding and FCS:

```text
0000  02 00 00 00 00 0b 02 00 00 00 00 0a 08 00 45 00
0010  00 21 00 01 00 00 40 11 f6 ac c0 00 02 0a c0 00
0020  02 14 9c 40 00 07 00 0d fb db 48 45 4c 4c 4f
```

After protection with the key `00 01 02 ... 0f`, packet number 1 and port number 1:

```text
0000  02 00 00 00 00 0b 02 00 00 00 00 0a 88 e5 2c 23
0010  00 00 00 01 02 00 00 00 00 0a 00 01 72 fd 46 13
0020  bf 1d 16 fb a2 9d 3f db 80 73 09 a3 fe c0 9b d3
0030  db 1a 03 8a 4a af 19 26 a5 22 50 aa f7 fd 28 ac
0040  0e d4 d5 7f 5e 49 d6 77 83 67 50 29 da 95 1e
```

| Offset | Bytes | Decode |
| --- | --- | --- |
| 0x00 | 12 bytes | MAC addresses, unchanged and authenticated |
| 0x0c | `88 e5` | EtherType MACsec |
| 0x0e | `2c` | 0010 1100: SC = 1, E = 1, C = 1, AN = 0 |
| 0x0f | `23` | SL = 35, since 2 (EtherType) + 33 (IP packet) = 35, under 48 |
| 0x10 | `00 00 00 01` | PN = 1 |
| 0x14 | `02 00 00 00 00 0a 00 01` | SCI: MAC address and port 1 |
| 0x1c | 35 bytes | Encrypted EtherType, IP and UDP |
| 0x3f | 16 bytes | ICV |

- Nonce: `02 00 00 00 00 0a 00 01` + `00 00 00 01`, 12 bytes. Every byte of it was already in the frame.
- Authenticated only: 12 + 16 = 28 bytes.
- Total: 28 + 35 + 16 = **79 bytes**, which is 47 + 32.

### 2. Overhead and MTU

| Case | Arithmetic | IP MTU |
| --- | --- | --- |
| Linux `macsec` on a 1500-byte device | 1500 - 16 (SecTAG with SCI) - 16 (ICV) | 1468 |
| A VLAN device on top of it | 1468 - 4 | 1464 |
| VXLAN over IPv4 on top of the `macsec` device | 1468 - 50 | 1418 |
| WireGuard over IPv4 on top of the `macsec` device | 1468 - 60 | 1408 |
| Keep 1500 for IP | Real device must allow 1500 + 32 | Real device MTU 1532 |

Linux always reserves the 8 SCI bytes in the default MTU, even if the SCI is not sent. The best fix is the last row. The hop is one link, so you control both ends, and hosts beyond it never notice.

Cost on the wire for full frames, using the 38 fixed bytes per frame from [[03 - Ethernet Frames and MAC Addressing]]:

- Without MACsec: 1500 / 1538 = 97.5%.
- With MACsec: 1500 / 1570 = 95.5%.
- For minimum frames: 84 bytes of wire time become 116, so the maximum packet rate falls by 28%.

### 3. How long does a 32-bit packet number last?

Time = 2^32 / packet rate. Wire bytes per frame are 116 (small) and 1570 (full).

| Link | Small frames | Time to 2^32 | Full frames | Time to 2^32 |
| --- | --- | --- | --- | --- |
| 10 Gbit/s | 10.78 million/s | 399 s | 0.796 million/s | 5394 s |
| 100 Gbit/s | 107.8 million/s | **39.9 s** | 7.96 million/s | 539 s |
| 400 Gbit/s | 431 million/s | **10.0 s** | 31.8 million/s | 135 s |

hostap asks for a new key at 75%, so at 100 Gbit/s with small frames after 29.9 s. That leaves 10 s to finish, against a hello interval of 2 s. At 400 Gbit/s only 2.5 s remain. This is why XPN exists. With 64 bits, 400 Gbit/s of small frames lasts about 1,356 years.

### 4. What a replay window exposes

A provider link reorders frames by up to 10 microseconds. At 100 Gbit/s with small frames, that is 107.8 million x 0.00001 = about 1,078 frames, so a window of 1,100 stops false drops.

Now the link goes quiet, at 10 frames per second. The last 1,100 frames span 110 seconds. Each can be replayed, any number of times, until the window moves on. A window counted in frames means a different *time* at each rate. MKA's reports of the lowest acceptable number exist to bound this.

### 5. An EAPOL frame

An identity response that hides the user name:

```text
0000  01 80 c2 00 00 03 02 00 00 00 00 0a 88 8e 02 00
0010  00 11 02 01 00 11 01 40 65 78 61 6d 70 6c 65 2e
0020  63 6f 6d
```

| Bytes | Decode |
| --- | --- |
| `88 8e` | EtherType EAPOL |
| `02 00 00 11` | Version 2, type 0 (EAP packet), body 17 bytes |
| `02 01 00 11` | EAP Response, identifier 1, length 17 = 4 + 1 + 12 |
| `01` | Type Identity |
| `40 65 ... 6d` | `@example.com`, 12 bytes |

The frame is 35 bytes, so Ethernet pads it to 60 before the FCS. The two length fields let the receiver ignore the padding.

### 6. The cost of lock-step fragments

EAP-TLS 1.3, with 4,000 bytes from the server and 3,000 bytes from the client. Each fragment carries up to 1,390 bytes.

- Server: 4000 / 1390 rounds up to 3 fragments. Client: 3000 / 1390 rounds up to 3.
- Requests to the RADIUS server: identity 1, ClientHello 1, two fragment ACKs, three client fragments, final empty response 1. Total **8 round trips**.
- Without fragmentation it would be 4.
- With 30 ms to the RADIUS server: 8 x 30 = **240 ms**, against 120 ms.

TLS 1.3 itself needs one round trip before the client sends its last flight. The framing around it multiplies that. Elliptic-curve certificates and short chains reduce the count, and so does session resumption, which RFC 9190 section 2.1.3 recommends.

One EAP packet of 1,400 bytes in RADIUS needs 1400 / 253, rounded up to 6 attributes, so 12 bytes of attribute headers. Add the RADIUS header (20), `Message-Authenticator` (18), UDP (8) and IPv4 (20): `1400 + 12 + 20 + 18 + 8 + 20 = 1478`. Only 22 bytes remain for all other attributes before a 1500-byte packet fragments. The usual symptom is certificate logins that hang while password logins work.

### 7. Hiding the number of tries

Each round of hunting and pecking succeeds with probability of about 1/2. The chance that a password needs more than 40 rounds is 2^-40 = 9.1 x 10^-13, about one in a trillion. This is the reason for `k = 40` in RFC 7664 section 4. An average password needs 2 rounds, so about 38 rounds are spent only on hiding.

## Design lessons

1. **Bind the login to the traffic.** Decision: derive frame keys from the authentication result. Trade-off: every frame pays for cryptography. Evidence: the MSK feeds MKA and the 4-way handshake, while wired 802.1X without MACsec falls back to checking a MAC address (`bridge(8)`, `locked`).

2. **Make the packet number the nonce, then guard the counter like a key.** Decision: no separate nonce field. Trade-off: any state error becomes a cryptographic failure. Evidence: in MACsec the 12 bytes that identify and order a frame are also the nonce, and KRACK shows the price. Make key installation idempotent: the same key again must change nothing.

3. **Size counters from the fastest future link, not from today's.** Decision: 64-bit state with a truncated field on the wire. Trade-off: the receiver must infer the upper bits, which fails after a very long gap. Evidence: XPN had to be added to MACsec by amendment, and example 3 shows why. ESP has the same extension.

4. **Put a key number in every frame.** Decision: two bits of AN allow the old and new keys to overlap. Trade-off: receivers hold two keys. Evidence: MKA's receive, transmit, retire order, and its status bits. Without the number, a key change needs a pause or trial decryption.

5. **State exactly what your replay window promises.** Decision: MACsec keeps one number, ESP keeps a list. Trade-off: simple hardware against exact duplicate rejection. Evidence: Seaman 2014 section 2.7, RFC 4303 section 3.4.3. If classes of traffic overtake each other, give each its own counter, as mac80211 does, instead of widening the window.

6. **Authenticate every bit that changes how the payload is parsed.** Decision: cover flags and lengths, and mask only what must change in transit. Trade-off: hardware that rewrites headers becomes harder to build. Evidence: the aggregation flaw in FragAttacks. The fix existed in the standard but was optional and not backward compatible, so it was not used in practice.

7. **Keep per-key state with the key.** Decision: partial fragments, windows and counters are destroyed with the key that protected them. Trade-off: some data is lost at a key change. Evidence: the mixed-key and fragment-cache attacks. mac80211 now tags fragments with a "key colour".

8. **Reveal nothing testable before the peer is authenticated.** Decision: use a password-authenticated exchange for low-entropy secrets. Trade-off: more computation, and so more exposure to flooding. Evidence: WPA2 message 2 against SAE. Do not share one password between an old and a new protocol.

9. **Avoid algorithms whose running time depends on a secret.** Decision: choose a direct mapping instead of try-until-it-works. Trade-off: more specification work at the start. Evidence: fixes to hunting and pecking in 2019 and 2022, and finally H2E. RFC 7664 section 4 records that reviewers had called the technique controversial.

10. **A cookie works only if the address is hard to fake.** Decision: SAE copied the anti-flooding token from IP protocols. Trade-off: it costs a round trip and gave little here. Evidence: on a radio link the attacker can use any MAC address and hear every token (Dragonblood, section 4.2.2). Check that a borrowed defence keeps its assumptions.

11. **Let the middle carry authentication without understanding it.** Decision: EAP pass-through. Trade-off: the middle cannot check what it carries, and it receives the session key. Evidence: RFC 3748 section 7.15 describes an authenticator that tells the two sides different things, and channel binding as the answer. Methods have changed several times without replacing switches.

12. **Decide per hop or end to end by asking who must read what.** This is the main choice, and it is not exclusive:

| Protect per hop when | Protect end to end when |
| --- | --- |
| You own both ends of the link | The path crosses equipment that you do not control |
| Low-level protocols need cover (ARP, spanning tree, LLDP) | The devices in the middle must not read the data |
| Devices in the middle must read headers, for hashing or policy | Identity belongs to an application or user, not to a port |
| Endpoints cannot be changed | Links change, for example when a client roams |

AWS states the limit in its own words: MACsec "does not provide end-to-end encryption across multiple sequential Ethernet or other network segments". RFC 8110 section 7 says the same about OWE. **Rule of thumb:** always protect a new protocol end to end, and treat link security as extra. The reason is that a sender cannot see whether each later hop is protected. To test it, list every device that holds plaintext and ask whether each one is trusted. The general argument is in [[50 - Protocol Design - Principles]].

## Failure modes

This table is this file's own summary. The causes follow from the mechanisms above, and the counters are the Linux names. It is not taken from one source.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| MACsec is up, pings work, large transfers hang | IP MTU larger than 1468 on a 1500-byte link. `OutPktsTooLong` rises | Raise the MTU of the real device by 32, or lower the MTU above it |
| Traffic stops some time after start, with static keys | Packet number exhausted, association inactive | Use MKA. Use XPN on fast links |
| Short, regular loss at 100 Gbit/s | Key changes too frequent for a 32-bit number | XPN cipher suite on both ends |
| `InPktsLate` rises | Reordering below MACsec, with replay window 0 | Find the reordering (link aggregation, provider priorities). Widen the window only as far as needed |
| `InPktsNotUsingSA` or `InPktsNoSCI` rises | Receiver lacks the key or the channel for this sender | Compare SCI, AN and CKN on both sides |
| MKA never sees a peer through a switch or carrier | Group address `01:80:C2:00:00:03` is not forwarded | Run MACsec on each link, or ask the carrier for a transparent service |
| MACsec "works" but a capture shows plaintext | Integrity-only mode, or fallback to plaintext | Turn encryption on. Use a must-secure policy |
| EAP-TLS hangs, password methods work | Large RADIUS packets fragmented and dropped on the way | Lower the EAP fragment size or `Framed-MTU`, allow fragments, or use RADIUS over TLS |
| All logins fail at one moment | Server or CA certificate expired, or RADIUS unreachable | Monitor expiry. Deploy more than one server |
| Clients roam slowly between access points | Full EAP exchange each time | Key caching, 802.11r, TLS resumption |
| Old devices cannot join after a WPA3 change | No SAE or PMF support | A separate network with its own password, not transition mode with a shared one |

## Debugging

**Order of work.** First admission, then keys, then frames. Do not look at MACsec counters before MKA shows a live peer.

| Question | Where to look |
| --- | --- |
| Is EAPOL arriving? | `tcpdump -e -i eth0 ether proto 0x888e` on the *real* device |
| Is traffic really protected? | `tcpdump -e -i eth0 ether proto 0x88e5` on the real device. The `macsec0` device always shows plaintext |
| Which keys, numbers and settings are active? | `ip -s macsec show` |
| What does MKA think? | `wpa_cli status`, and debug output from wpa_supplicant |
| Which Wi-Fi security was negotiated? | `wpa_cli status`: look at key management, ciphers and PMF |

MACsec counters, with names as Linux prints them:

| Counter | Meaning |
| --- | --- |
| `InPktsOK` | Valid frames |
| `InPktsNotValid` | Failed the integrity check and dropped: wrong key, damage or attack |
| `InPktsInvalid` | Failed the check but delivered, in `check` mode |
| `InPktsLate` | Below the window, dropped |
| `InPktsDelayed` | Below the window, delivered because replay protection is off |
| `InPktsNoTag` | Plaintext dropped in `strict` mode |
| `InPktsUntagged` | Plaintext accepted |
| `InPktsBadTag` | Malformed SecTAG |
| `OutPktsTooLong` | Dropped before sending because of the MTU |

`InPktsDelayed` is a useful idea to copy. It tells you what strict replay protection *would* drop before you turn it on (Seaman, 2012).

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
| --- | --- | --- | --- |
| Plaintext on an offloaded MACsec port | Not read directly. The kernel comment states that the behaviour "violates the MACsec protocol standard" | Linux v7.4 `drivers/net/macsec.c`, `handle_not_macsec()`: with offload, and a driver that does not set `rx_uses_md_dst`, untagged frames to the device address are delivered as if protected | Isolation can fail with offload. Prefer software mode, or a driver that sets the flag, and test by sending plaintext |
| Server certificate check | RFC 5216 section 5.3: peer and server MUST validate that the certificate identities are appropriate. RFC 9190 section 2.2 adds name matching | `wpa_supplicant.conf`: without `ca_cert` or `ca_path`, the server certificate is not verified | Always set `ca_cert` and `domain_match` or `domain_suffix_match` |
| Certificate revocation in EAP-TLS 1.3 | RFC 9190 section 5.4: revocation status MUST be checked | wpa_supplicant 2.12.2 uses OCSP stapling (the server attaches a signed status for its certificate) only if the `ocsp` option is set | Set `ocsp=2` or higher if your server staples responses |
| TLS 1.3 for EAP | RFC 9190 and RFC 9427 define it | wpa_supplicant 2.12.2 disables TLS 1.3 for EAP by default and calls it experimental (`tls_disable_tlsv1_3`) | You may lack encrypted client certificates and guaranteed forward secrecy. Check the negotiated version |
| EAP retransmission timer | RFC 3748 section 4.3: SHOULD be estimated dynamically | The hostapd EAP server starts at 3 s and doubles, up to 20 s. A comment says estimation is not yet implemented | A lost frame costs at least 3 s at login |
| Integrity of RADIUS messages without EAP | RFC 3579 section 3.2: `Message-Authenticator` MAY be used in any Access-Request, and is required only with EAP | hostapd 2.12.2 requires it in all authentication cases by default | hostapd is stricter, because of Blast-RADIUS. Old servers may need an update |
| Rounds in Dragonfly | RFC 7664 section 4: at least 40 RECOMMENDED | hostap uses 40 for elliptic curves, but 1 for some finite-field groups whose prime is close to a power of two | Use curve groups such as 19 |
| Dragonfly pseudocode | RFC 7664 section 3.2.2 passes `seed` to the KDF. Verified erratum 5754 corrects it to `base` | hostap derives the value from the hash output (`pwd_seed`), as the correction says | Read errata before you implement |
| MACsec cipher identifier | The kernel header cites table 14-1 of 802.1AE-2018 for `0080C20001000001` | Linux still reports the older `0080020001000001` for GCM-AES-128, marked deprecated. hostap uses the older value too | Accept both values when parsing |

## Checklist

- [ ] The threat is named: outsider on the wire, malicious neighbour, or a device in the middle.
- [ ] 802.1X on wired ports is combined with MACsec where an attacker could reach the cable.
- [ ] Clients verify the CA and the name of the EAP server.
- [ ] RADIUS requires `Message-Authenticator`, or runs inside TLS.
- [ ] MACsec has encryption on, replay protection on, and validation `strict`.
- [ ] Keys come from MKA, never from static SAKs.
- [ ] XPN is used at 100 Gbit/s and above.
- [ ] The real device's MTU leaves room for 32 more bytes.
- [ ] The behaviour when key agreement fails (open or closed) is a decision, not a default.
- [ ] Wi-Fi uses WPA3 or WPA2 with PMF required, and no shared password across the two.
- [ ] Sensitive traffic is also protected end to end.
- [ ] For your own protocol: installing the same key twice changes nothing, and every parsing flag is authenticated.

## Try it yourself

1. In two network namespaces joined by a veth pair, build a MACsec link with static keys. Goal: compare a capture on the real device with one on the MACsec device. Observe which header fields stay visible.
2. On the same setup, start the transmit packet number close to 2^32. Goal: see what Linux does when it runs out. Observe the state of the association and the counters.
3. Send large packets through the MACsec device after raising its MTU as far as it allows, then raise the MTU of the underlying devices. Goal: match the limits to example 2. Observe `OutPktsTooLong`.
4. Add reordering below MACsec with `netem`, and compare window 0 with a larger window. Goal: relate the reordering depth to `InPktsLate`.

## Sources

IEEE 802.1X, 802.1AE and 802.11 were **not read**. Clause numbers of those standards are not cited as authority. The Wi-Fi Alliance WPA3 specification was also not read, because its download needs a login. Facts about them come from the sources below.

RFCs:

- RFC 2865, Remote Authentication Dial In User Service (RADIUS); RFC 3579, RADIUS Support For EAP; RFC 3580, IEEE 802.1X RADIUS Usage Guidelines
- RFC 3748, Extensible Authentication Protocol (EAP) (updated by RFC 5247 and RFC 7057)
- RFC 4186, EAP-SIM; RFC 9048, EAP-AKA'; RFC 5931, EAP-pwd (named only)
- RFC 4303, IP Encapsulating Security Payload (ESP)
- RFC 5216, The EAP-TLS Authentication Protocol; RFC 9190, EAP-TLS 1.3; RFC 9427, TLS-Based EAP Types for Use with TLS 1.3
- RFC 5281, EAP-TTLSv0; RFC 9930, Tunnel EAP (TEAP) Version 1, which obsoletes RFC 7170
- RFC 6614, TLS Encryption for RADIUS; RFC 7360, DTLS as a Transport Layer for RADIUS; RFC 9765, RADIUS/1.1
- RFC 7664, Dragonfly Key Exchange, with verified erratum 5754 (read 2026-12-25)
- RFC 8110, Opportunistic Wireless Encryption; RFC 9672, Transferring OWE to the IEEE 802.11 Working Group

Internet-Draft, not a standard: draft-ietf-radext-radiusdtls-bis-18, "RadSec: RADIUS over TLS and DTLS" (status on the IETF Datatracker read 2026-12-25).

Contributions to the IEEE 802.1 working group, public but not standards:

- M. Seaman, "Preemption and MACsec replay protection", revision 1.1, 30 November 2014 (sections 1 and 2 read)
- M. Seaman, "The XPN recovery algorithm", revision 2.0, 29 June 2012 (first part read)

Papers and research pages (read 2026-12-25):

- M. Vanhoef and F. Piessens, "Key Reinstallation Attacks: Forcing Nonce Reuse in WPA2", ACM CCS 2017 (sections 2 and 6 read)
- M. Vanhoef and E. Ronen, "Dragonblood: Analyzing the Dragonfly Handshake of WPA3 and EAP-pwd", IEEE Symposium on Security and Privacy 2020 (introduction and section 4 read)
- M. Vanhoef, "Fragment and Forge: Breaking Wi-Fi Through Frame Aggregation and Fragmentation", USENIX Security 2021 (author's summary at fragattacks.com read)
- S. Goldberg and others, "RADIUS/UDP Considered Harmful", USENIX Security 2024 (authors' summary at blastradius.fail read)

Software and project documentation:

- Linux v7.4 `drivers/net/macsec.c`, `include/net/macsec.h`, `include/uapi/linux/if_macsec.h`, `net/8021q/vlan_dev.c`, `net/bridge/br_input.c`, `net/mac80211/key.c`, `net/mac80211/wpa.c`, `net/mac80211/rx.c`, `include/linux/ieee80211.h`, `Documentation/networking/psp.rst`
- iproute2 v7.4.0 `ip-macsec(8)` and `bridge(8)`
- hostapd and wpa_supplicant 2.12.2 from w1.fi: `hostapd.conf`, `wpa_supplicant.conf`, `src/pae/`, `src/common/sae.c`, `src/common/dragonfly.c`, `src/common/wpa_common.c`, `src/eap_server/eap_server.c`, `src/eap_peer/eap_tls_common.c`
- hostap security advisories 2017-1, 2019-1, 2019-6, 2022-1, 2024-1 and 2024-2 at w1.fi/security (read 2026-12-25)

Other official pages (read 2026-12-25):

- IANA registries: EAP method types, and IEEE 802 numbers (EtherTypes)
- Wi-Fi Alliance, "Security" page
- AWS Direct Connect User Guide, "MAC Security in Direct Connect"
- Google, "PSP Architecture Specification", from the GitHub repository `google/psp`

## Self-check questions

1. A switch port uses 802.1X without MACsec. A legitimate laptop has logged in. How can another device on the same cable still send traffic, and what would stop it?
2. Why can MACsec use a 12-byte nonce without a nonce field in the frame?
3. A MACsec receiver uses a replay window of 100. A valid frame with a number 20 below the highest arrives twice. What happens, and what would ESP do?
4. Why does a key change with MKA lose no frames?
5. The 4-way handshake was formally proven secure. How could KRACK exist?
6. In WPA3 transition mode the client detects the downgrade to WPA2. Why is that not enough?
7. Your real device has an MTU of 9000. What IP MTU does Linux give a MACsec device on it, and what does a VLAN device above that get?
8. All links in your datacentre use MACsec. Name two reasons to still use TLS between services.

> [!success]- Answers
> 1. The switch now checks only the source MAC address, which the other device can copy. MACsec stops it, because each frame needs an integrity value made with a key from the login.
> 2. The nonce is the SCI plus the packet number. Both are already in the frame, or can be derived from the source address when the SCI is left out.
> 3. MACsec accepts both copies, because it only checks that the number is not below the window. ESP remembers which numbers arrived and drops the second copy.
> 4. Each frame names its key with the AN. Stations first install the new key for receiving, then report it, then the sender switches, and the old key is removed after a delay. Frames in flight under either key can be read.
> 5. The proof did not cover when a key is installed. A retransmitted message 3 caused the same key to be installed again, which reset the packet number and repeated nonces.
> 6. The detection happens after the client has sent message 2. That message is enough for an attacker to test passwords offline.
> 7. 9000 - 32 = 8968 for the MACsec device, and 8964 for the VLAN device.
> 8. Any two of these: every switch sees plaintext, MACsec identifies ports rather than services, a hop outside your control may be unprotected, and a link may silently fall back to plaintext.

**Next:** [[08 - Constrained-Device Networking]]
