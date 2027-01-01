#homelab #sso #envoy #cloudflare #microk8s

Hey all 👋

My metrics and logs are behind a login, a second factor, two separate token checks and a list of permitted paths.

They're also readable without any login at all, if you're standing in my house.

Both of those are on purpose, and the second one took me longer to get right.

---

## 💻 And Then There Was One

A quick census of the cluster: one. dell's bootloader kept failing, and my position on that is on record: "I don't feel like getting into bootloader." So the front door, the login, the database behind the login, and everything the login protects would all live on msi, a laptop.

If that laptop goes, they all go together. At least nobody has to wait for anybody.

---

## 🛣️ The Gateway Nobody Used

I had a perfectly good gateway already. Envoy, neatly configured, in charge of traffic. It was in charge of traffic the way a toll booth is when there's a bypass: the Cloudflare tunnel from [[🕳️ Episode 9 - Tunnel Vision|Episode 9]] pointed straight at Grafana and Airflow, and every visitor from the internet drove around it.

So the tunnel got a gateway of its own. A second Envoy, with no address on my LAN, and a network rule that lets in only the tunnel's pods and the metrics scraper.

Why a second one, when another listener on the first would've been cheaper? Because of a header. Cloudflare writes the visitor's real address into `CF-Connecting-IP`, and the rate limits count visitors by it. On a shared gateway, any device in my house could write whatever it liked in there. On one that only the tunnel can reach, the header is always Cloudflare's handwriting.

```mermaid
flowchart LR
  net[Anyone, anywhere] --> cf[Cloudflare tunnel] --> pub[Public gateway<br/>login required]
  home[Someone in my house] --> lan[LAN gateway<br/>no login for logs and metrics]
  pub --> apps[Grafana, Airflow,<br/>metrics, logs]
  lan --> apps
```

It needed one change to my Cloudflare program, the Go one from [[☁️ Episode 14 - Cloudflare, But Make It Code|Episode 14]]. Here's the entire review that change received from reality:

```plaintext
matchSNItoHost must be a string
```

I had added a true/false setting to a program that only accepted text. It compiled, so it got called done, and nobody ran the program's own validation until the real deployment did. Nothing at Cloudflare had changed yet. It was the gentlest possible introduction to what would become this project's favourite genre.

---

## 🧱 A Wall for Apps That Have None

Grafana and Airflow know what users are. They can speak OpenID Connect themselves and sort people into roles. The metrics and logs pages can't. They have no concept of "you". So for those two, Envoy does the whole login at the gateway, and the app never finds out there was one.

My rule of thumb: if an app needs to know **who** you are, let it do the login. If it only needs to know **that** you're allowed in, build a wall.

The wall had a hole in it, and I'd have walked right past. Envoy's `oidc` block runs the login, stores the tokens, and looks exactly like security. It doesn't verify them. Signature, issuer, audience: not its department. That's a separate block called `jwt`, and you have to ask for it:

```yaml
jwt:
  providers:
    - name: sso
      issuer: https://auth.sanskararora.in
      audiences: [vmui-metrics]
```

The `audiences` line is the one to stare at. Without it, a token issued for *any* of my apps would open this one, like a cinema that checks you're holding a ticket and never reads the title.

Behind Envoy sits vmauth, which checks the token again and only allows read paths. I'd nearly dropped it that same evening. Envoy alone was enough, and vmauth was one more pod. Then it was pointed out that I'd also be dropping the only place where "may read metrics" could ever become "may read *these* metrics". My full change of heart: "don't drop vmauth then, I need the fine-grained control". It had been out of the design for well under a day.

---

## 🔦 The Door I Left Open

For ten days the plan said that the local names, the ones that only work at home, would redirect to the public login. One way in. Very tidy. The option table listed the drawback right beside it: the apps are down whenever the internet is.

I'd read that row. I had approved that row. Then, about to build it, I pictured the actual evening:

> having SSO everywhere is good, but if the cluster loses connectivity and I hard-wire into its network to fix it, I don't want to not be able to see my own logs

The login needs the internet. It needs Kratos, Hydra and Postgres. Logs are what you want on the day one of those is dead. Locking them behind the very thing I'd be repairing is keeping the fire extinguisher inside the fireplace.

So the local names kept working without single sign-on. Logs and metrics open straight up. Grafana and Airflow keep a local admin with a password. On the public names it's the reverse: the single sign-on is the only way in, and the gateway turns away password logins before they reach the app.

It's a good decision. I'd make it again. It also rests on an assumption that isn't in any options table: that there's nothing in my logs worth stealing.

---

## 🧠 What This Taught Me

- **Trust a header only when you control everyone who can send it.**
- **Running a login isn't the same as checking a token.** In Envoy those are two blocks, and only one of them looks missing.
- **Always set the audience.** Otherwise every token you issue is a master key.
- **Your emergency route can't depend on the thing that's having the emergency.**
- **Compiled is a low bar.**

## 🚀 What's Next

The doors are up, and so far they'd open for anyone with an account. The next piece is the one that decides: a small Go service in the single spot every login has to pass. It's in [[🔐 Part 3 - One Gate to Rule Them All|Part 3]], and it's the most suspicious thing I have ever written.

## 💬 Final Thoughts

I spent an evening making it very hard to get into my house from the internet, then walked around the side and propped a door open with a brick. Ask me why, and I can show you the log of the day the power went out.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, and a brick 🧱.
