#homelab #sso #ory #kubernetes

One login for the whole homelab, with a second factor for everybody, built from Ory's open source parts and one small Go service that says no for a living.

I could've installed something off the shelf and been done sooner. But I was tired of signing in and out of everything, I wanted to understand how single sign-on works underneath, and I have never met a one-minute chore I couldn't spend three weeks automating. It took two hours of questions, ten days of silence, and six days of building. This is the story of those six days, in the order they happened.

## 🗺️ Who Does What

```mermaid
flowchart LR
  you[You] --> gate[Envoy Gateway]
  gate --> apps[Grafana, Airflow,<br/>metrics, logs]
  gate --> ui[sso-ui<br/>pages and rules]
  ui --> kratos[Kratos<br/>who you are]
  ui --> hydra[Hydra<br/>tokens]
  ui --> keto[Keto<br/>who holds which role]
  ui --> rec[iam-reconciler]
  rec --> apps
```

- **Kratos** knows people: accounts, passwords, GitHub links, authenticator codes, sessions.
- **Hydra** hands out tokens, and has no idea who anybody is.
- **Keto** remembers who holds which role.
- **`sso-ui`** is mine. It sits where the other three meet, and every login has to get past it.
- **`iam-reconciler`** is mine too. It makes roles inside Airflow and checks that Airflow really made them.

## 📚 Reading Order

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

The code is public: the cluster lives in [lab](https://github.com/snskArora/lab), the two Go services in [tools](https://github.com/snskArora/tools).
