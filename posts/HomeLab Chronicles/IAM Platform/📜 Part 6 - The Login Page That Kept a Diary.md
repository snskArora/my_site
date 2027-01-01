#homelab #sso #security #logging #ory

Hey all 👋

The first full security audit of my login system came back with 65 findings. One of them was marked critical.

It wasn't in the code I'd written. It was in the page I hadn't got round to replacing.

---

## 📖 Dear Diary

Ory gives you the engine of a login system and, to get you started, a stock set of pages to put in front of it. I used those at first. My own were planned for later, mostly because I didn't want to be stuck with somebody else's taste in buttons.

The stock page has a habit. For every request it receives, it writes down the headers. All of them, in full, like a doorman who keeps a diary: who came, what browser they had, where they'd come from.

And which cookies they were carrying.

On most websites the login page is the dullest page there is. On mine, it's the one place where everyone's session cookie is guaranteed to show up. And a session cookie is not a hint about your login. It *is* your login. Whoever holds it has already typed the password. They've already entered the code from the authenticator app. They're you, until it expires.

---

## 🧩 Three Good Ideas Walk into a Bar

A diary is only a problem if somebody can read it. So follow the line of text.

**Good idea one:** collect everything. Every pod's output goes to VictoriaLogs and stays for 14 days, because [[🐈 Episode 11 - schrodingers cluster|Episode 11]] taught me what it's like to debug a cluster that left no evidence.

**Good idea two:** log requests in detail. Somebody at some point was debugging a login flow, and headers help.

**Good idea three:** mine. When the internet is down and the login is dead, I still need my logs. So inside the house, the log viewer opens without one. I had argued for that. I'd used a double negative for emphasis. ([[🖥️ Part 2 - One Node, Public Login|Part 2]] has the speech.)

Every one of those survives a code review. Now put them in a row. The login page writes down your session. The collector files it. The viewer shows it to anybody on my LAN who asks, with no login, because of emergencies.

I built a login with two factors and then published the results in the next room.

---

## 🔦 Checking the Obvious, Hoping to Be Wrong

Theory is cheap, so the audit counted. In the previous 24 hours, in the login page's log:

```plaintext
lines with a cookie header        104
  ... holding a Kratos session     41
  ... holding a Hydra session      16
```

Then the same search from a machine at home, with no credentials whatsoever. The log viewer answered 200 and returned a count: 41.

The same 41.

What gets me is that the serious parts of the system had been careful. Kratos and Hydra both hide these values in their own logs. Somebody at Ory had thought about it and done it properly. Then the page standing in front of them read everything aloud.

---

## ⏰ Twenty-Eight Hours

The fix took very little. Stop the page from logging headers.

The fix was ready on the day of the finding. Then it sat in my working tree, unpushed, doing nothing, because the audit had more rounds to run and I was busy finding more problems. There were always more. They were interesting! And behind them, in production, the diary kept its entries neat and up to date.

```plaintext
finding                about 22:45, 28 December
fix live               about 02:48, 30 December
last line leaked       one minute after that
```

About 28 hours from knowing to fixing. About 51 since the page first went up.

I have read a lot of incident reports with a gap like that in them, and I always wondered what those people had been doing. Now I know. They were being thorough.

Once it was live, every session in the system got signed out, mine included. A stolen cookie is only worth something while the session behind it is alive, so the quickest way to make 14 days of logs harmless was to make every cookie in them point at nothing.

---

## 🔁 The Sequel Nobody Ordered

You'd think that once you've been bitten by a cookie in a log, you'd go and check all the other logs.

Round seven of the audit did it for me. One of the components that normally hides these values had a narrow error path where it didn't: refuse a certain kind of request, and the log line about the refusal had the full cookie in it.

No such line turned up in the logs I had, so that one was a loaded gun in a locked drawer. It still got unloaded. That field is now dropped on the way in, before anything is stored. And this time it got tested against a real copy of the log store, with a made-up secret: one stored under the old setting, zero under the new.

The first fix taught the page to stop writing. The second one taught the archive to stop accepting. I should've started with the second. I don't control what every program decides to write down, but I do own the filing cabinet.

---

## 🧱 The Brick Stays

The obvious reaction is to put a login on the log viewer at home. It still doesn't have one.

The reason for leaving it open hasn't changed. On the day Kratos is down, a login in front of the logs is a lock with the key inside. What changed is what I think the open door *means*. I'd treated "no login at home" as a convenience, a little shortcut for me. It's a statement about the contents: everything in there is fit for anyone in the house to read. I had made that promise without once checking the contents.

So now it's treated like a promise. No secrets go in. If something can't keep its mouth shut, it gets filtered at the cabinet.

---

## 🧠 What This Taught Me

- **Follow the data across components, not the components one at a time.** Each of mine passed on its own.
- **Search your logs for your own cookie.** Sign in, grep for it. It takes a minute, and I really do recommend sitting down first.
- **Strip secrets where logs arrive.** Every program upstream is somebody else's good intentions.
- **Ship the critical fix, then keep auditing.** A finding doesn't get less critical because you've found six more.
- **An open door is a promise about what's behind it.**

## 🚀 What's Next

The stock page is out of the picture now, and my own pages have its job. So that's the worst finding dealt with. The most embarrassing one is next, in [[🧪 Part 7 - Green Is Not a Proof|Part 7]]: the audit changed one word in my code from "reject" to "accept", ran all my tests, and waited for somebody to object.

## 💬 Final Thoughts

Two factors, two gateways and a tunnel, all to keep out strangers on the internet. The leak ran from my own login page, through my own collector, to my own log viewer, without ever leaving the laptop. Nobody broke in. I was sending it to myself, and I'd even set the retention.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, a cup of tea 🍵, and a diary 📔, closed.
