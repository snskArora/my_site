#homelab #sso #ory #authorization #golang

Hey all 👋

At 05:41 on New Year's Day, I sent this message, which I stand by:

> A, yes go ahead, shoot captain shoot!!

Some people see in the new year with fireworks. I was replacing groups with roles.

The reason goes back two days, to a simple question I'd asked about my own system and hadn't enjoyed the answer to.

---

## 🦗 Does It Know?

The question was: how does Ory find out that a new app has been connected, and which roles that app has?

It doesn't.

It really doesn't. I had pictured some kind of introduction. App arrives, app says hello, app presents its roles. Instead, I was the introduction. Access went by groups, plain words like `grafana` and `metrics` attached to an account, and every app had its own little piece of config explaining what those words meant to it. Nothing checked that the pieces agreed.

You could put someone in a group called `grafanna`, with the extra n. The system would accept it, store it, and put it in every token it issued for them. Nothing would complain. That person would just never get into Grafana, and would be quite right to blame me.

It was an identity platform held together by my spelling.

What I wanted was the thing Google Cloud has. One page. Pick a person, see their roles, add one, remove one. And every role on that page has to be *real*: known to the login system, and existing in the app under exactly that meaning.

---

## 📇 Apps, Introduce Yourselves (in Writing)

So now each app has a role file, sitting next to it in git. Grafana's, trimmed a little:

```json
{
  "app": "grafana",
  "title": "Grafana",
  "roles": [
    { "name": "grafana.view", "title": "See dashboards and query all metrics and logs", "app_role": "Viewer", "viewer": true },
    { "name": "grafana.edit", "title": "Change dashboards", "app_role": "Editor" },
    { "name": "grafana.admin", "title": "Manage Grafana", "app_role": "Admin" }
  ]
}
```

The name on the left is mine. The `app_role` is what the app itself calls it. If I hold `grafana.edit`, my token says `Editor`, and Grafana doesn't have to interpret anything.

Why not let apps announce their own roles when they start? Because then a compromised app could invent one. It's the difference between a guest list and letting people shout their names through the door.

---

## 🧙 The One I Said I'd Never Need

Ory has a component for who-may-do-what, called Keto. In the first briefing for this project, back on 17 December, it got one line: "No, nothing here needs it."

Two weeks later it holds every role in the house.

For people alone I still wouldn't need it. A table with two columns would do. What changed is who counts as "people". I want programs to have identities as well, and I want a person to be able to act *as* a program for a while, with that program's access. Once those are on the list, the questions stop fitting in two columns:

```plaintext
asha      is a member of   oncall
oncall    includes         grafana.edit, logs.read
asha      may act as       sp:pg-readonly
```

That's Keto's native language: one kind of sentence, whether the subject is a human, a bundle of roles, or a cron job.

There were arguments against, and I had them read out to me before saying yes. It keeps no history. It has no login on its admin side, so it has to be walled off by the network. And if it's down, nobody gets in. I made my peace with that one. A bouncer who loses the list should shut the door.

---

## 🌅 Shoot, Captain

Everything above was settled in the small hours, and at 05:41 I said go. By 06:07 it was pushed: Keto, the new login service, and every app switched from groups to roles. Direct switch, no running the two side by side. My risk assessment for that was: "I am OK with that since I am the only one using it as of now."

Somewhere in the middle of that, I ran the script that copies the old groups across:

```plaintext
services "keto-read" not found
```

Keto didn't exist. I'd been too quick. Flux, which applies my git repo to the cluster, hadn't got round to the first push yet, and I was standing in an empty plot asking for the receptionist.

Ten minutes later it did exist, and the script finished with my favourite line of output from the entire project:

```plaintext
Everyone has the same access through roles as through groups
```

On a day for changes, nothing had changed. Exactly as planned.

The old groups live on as **bundles**, which are roles that travel together. There are two special ones. `viewer` gets you read-only access across the apps, and a new app joins it by putting a mark in its role file. And `admins` gets everything. I was asked how that should work and replied with something close to philosophy: "admin by definition is * meaning every role known to Ory."

(Every role except those of one other app of mine, which still runs on groups. Every philosophy has one of those.)

---

## 🧯 Giving Is a Privilege, Taking Is a Right

By a quarter to seven there was a management page. People, roles, bundles, and a log of who changed what. You need to be an admin, with a code from your authenticator, and to have signed in within the last fifteen minutes.

The part I thought about most is invisible: what happens when something's broken?

The log entry gets written first, then the change is made. So suppose the log is down. Refuse everything? Then on a bad day you can't remove a person who needs removing. Allow everything? Then on a bad day someone hands out access and there's no trace.

So the two directions get different rules:

- **Giving** access needs the log. No log, no role.
- **Taking** access away always works. Log or no log, app up or app down.

The same lopsidedness shows up everywhere else. You can't remove the last administrator. And the login service may add lines to the log and read them, but it isn't allowed to change or delete one, because a log that the suspect can edit is just a novel.

---

## 🧊 Frozen Is Worse Than Dead

Two things turned up while building it, and both would've been nasty in the wild.

The first was about names. In [[✉️ Part 10 - Invite Only|Part 10]] I said that changing your username costs you all your access. That was built for groups. Roles live somewhere else, so someone who changed their name would've lost their groups, and kept every role they had. The rule was still there. It was guarding an empty room.

The second was Postgres. The log lives there, and I'd handled "the database is down": you get an error at once, and the rules above kick in. Then it got tested with a database that was *frozen*. Not refusing. Just not answering.

The code waited. And it kept waiting, forever, politely, while holding the lock that every account change needs. So one silent database would've meant that nobody could be removed from anything.

Everything has a three-second limit now. Being dead, it turns out, is a perfectly good way to fail. It's the ones who don't pick up that ruin your evening.

---

## 🧠 What This Taught Me

- **Ask how your system learns about new things.** If the answer is you, write a file and have something check it.
- **A typo that's accepted is worse than one that's refused.**
- **Treat giving and taking access differently when things break.** Taking away must never wait.
- **When you move where something's stored, go and find every rule that looked in the old place.**
- **Test frozen, not only down.** Put a time limit on every call.

## 🚀 What's Next

Grafana has three roles and that's all it will ever have. Airflow lets you build your own, down to a single DAG, and I wanted to do that from my page instead of Airflow's. It has an API for this. It's a wonderfully agreeable API. [[🛠️ Part 12 - The API That Says Yes|Part 12]].

## 💬 Final Thoughts

By breakfast on 1 January, I had role-based access control, bundles, an audit trail and a management console, for an organisation consisting of me. Never has one man been so well governed. I also can't fire myself. The system won't have it.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, a cup of tea 🍵, a diary 📔, a hammer 🔨, a receipt 🧾, a passport 🛂, an invitation ✉️, and an org chart 🗂️ with one box.
