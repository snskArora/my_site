#homelab #sso #ory #kubernetes

Hey all 👋

My homelab now has an identity platform. It has roles, bundles of roles, a management console, an append-only change log, and a separate service that makes sure Airflow isn't lying about permissions.

It has one regular user. Hi.

---

## 🔑 A Key for Every Door

It started with a small, boring irritation. Grafana wanted a password. Airflow wanted a different one. Metrics and logs wanted nothing at all, which was worse. I was signing in and out of things all day like a hotel cleaner with a ring of forty keys, and I wanted one.

There are products for this. Any of them would've had me done sooner. But then I'd have a login page and no idea how it works, and the not knowing was half the itch. So I picked Ory, which is less a product than a box of very good parts with no picture on the lid, and started putting them together.

Two hours of questions on 17 December. Ten days of nothing. Then six days, ending on New Year's morning, in which an empty namespace became a front door.

The result is one sign-in: GitHub or a password, then a code from an authenticator app, and every app I'm allowed into simply opens. What happened in between didn't fit in an episode, so it got a series of its own, inside this one.

---

## 🚪 This Way In

> [!tip] The subseries
> **[[IAM Platform/_landing|The IAM Platform]]**, twelve parts, in the order they happened.

**Building the door**

1. [[🧭 Part 1 - Two Hours of Questions|Two Hours of Questions]]: everything that got decided before the first line of YAML, and how much of it lasted.
2. [[🖥️ Part 2 - One Node, Public Login|One Node, Public Login]]: two front doors, one of them unlocked on purpose.
3. [[🔐 Part 3 - One Gate to Rule Them All|One Gate to Rule Them All]]: forcing a second factor on everyone when neither product will.

**Finding out it doesn't close**

4. [[🪲 Part 4 - Four Bugs in an Hour|Four Bugs in an Hour]]: a valid token, refused.
5. [[🚪 Part 5 - Logout Is a Lie|Logout Is a Lie]]: the sign-out button that worked for five minutes.
6. [[📜 Part 6 - The Login Page That Kept a Diary|The Login Page That Kept a Diary]]: the worst thing the audit found.
7. [[🧪 Part 7 - Green Is Not a Proof|Green Is Not a Proof]]: swapping "reject" for "accept" and watching every test pass.
8. [[🔎 Part 8 - The Audit That Wouldn't End|The Audit That Wouldn't End]]: ten rounds, 20 million tokens, and when to stop looking.

**Deciding who gets in**

9. [[🕒 Part 9 - Thirty Days in Airflow|Thirty Days in Airflow]]: what "removed" means to an app with its own memory.
10. [[✉️ Part 10 - Invite Only|Invite Only]]: proving an email is real without sending one.
11. [[☁️ Part 11 - A Small GCP at Home|A Small GCP at Home]]: roles, bundles, and a New Year's morning.
12. [[🛠️ Part 12 - The API That Says Yes|The API That Says Yes]]: Airflow confirms a change it never made.

If you only have time for one, take [[🚪 Part 5 - Logout Is a Lie|Part 5]]. If you enjoy watching someone realise what they've done, take [[📜 Part 6 - The Login Page That Kept a Diary|Part 6]].

---

## 🚀 What's Next

Yes, [[🪞 Episode 18 - Mirror, Mirror|Episode 18]] left alerting as the oldest resident of the backlog. It still is. I built it a very secure front door instead.

## 💬 Final Thoughts

Most people solve "too many passwords" with a password manager. It takes an afternoon. I can report that the other way is slower, and that I'd do it again, and that both of those facts are probably a diagnosis.

Popcorn 🍿, a mirror 🪞, and a key 🔑, singular, which was the entire point.
