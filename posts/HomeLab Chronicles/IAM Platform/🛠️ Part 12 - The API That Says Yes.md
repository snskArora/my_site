#homelab #airflow #sso #golang #api

Hey all 👋

I asked Airflow to take a permission away from a role.

It said done. It even showed me the role afterwards, and the permission was gone from the list.

Then I asked again, separately, what was in the role. The permission was right where I'd left it.

---

## 🛠️ One DAG, Please

Some context for the argument we're about to have.

Airflow lets you build your own roles out of tiny permissions: may see this, may edit that, may start this one DAG and no others. Since [[☁️ Part 11 - A Small GCP at Home|Part 11]] I have a page where I manage who gets what, and I wanted to make those roles there. Pick a starting point, tick some boxes, save, and the role appears inside Airflow by itself.

Making roles inside Airflow takes an Airflow administrator. My login service was not going to be that. It faces the internet, and handing it admin rights over other apps is like asking the receptionist to carry the master keys around, because reception is so central.

So there's a second small Go program, `iam-reconciler`, which sits well away from the road. Only the login service may talk to it. It may talk only to Airflow, and to DNS so it can find Airflow. It makes roles, changes them, checks them, deletes them, and has no other hobbies.

The plan for the test was the usual one: a pretend Airflow that answers like the real one. But I'd been burned by a pretend Kratos already ([[🧪 Part 7 - Green Is Not a Proof|Part 7]], the understudy). This time I used the real thing, the same 2.32 GB image the cluster runs, in a throwaway container on my laptop.

That container paid for itself three times before lunch. Well, it was seven in the morning. Before breakfast.

---

## 🎁 Surprise One: Yes Means No

The first is the one I opened with. Here's how it goes.

A role has permissions A, B and C. You send Airflow an update: this role should have A and B. Airflow answers with success, and a picture of the role: A and B.

What it has done is *add* A and B. They were there already, so nothing happened. C was never touched. The role API only ever adds. And then, to keep everybody's spirits up, the answer describes the role you asked for instead of the one you've got.

It's a barber who takes nothing off, and then holds up a photo of the haircut you wanted instead of a mirror.

For most software that's a nuisance. Here, it means I could look at a page that says somebody lost a permission, backed by an API that says somebody lost a permission, about somebody who hasn't lost a permission.

A stand-in would never have shown me this. I'd have written one where removing something removes it, because who wouldn't?

The fix has two halves. In Airflow's own login config, for roles with my `airflow.` prefix only, an update now replaces instead of adding. And the reconciler never takes Airflow's word for anything again. After every change it asks, in a separate request, what's really in the role, and compares. If an Airflow upgrade ever drops my fix, that comparison is what'll tell me.

---

## 👻 Surprise Two: Your DAG Doesn't Exist

Next I tried to give a role rights on one particular DAG. Refused. No such thing.

I could see the DAG. It was on the screen. But in the permission system, a DAG doesn't exist until some role has mentioned it. And no role could mention it, because it didn't exist. Somewhere in there is a very good short story by Kafka. (The author. The other one has its own permission system.)

So the config got a second small addition: if a DAG is real and the record is missing, create the record.

---

## 🪤 Surprise Three: The Obvious One Is a Decoy

Now I had a role, and a DAG, and I needed the permission for "may start this DAG". And there it was in the list, `DAG Run:<name>`. Perfect. It could hardly be more clearly labelled.

Airflow considers that one deprecated. You can grant it. It saves. And starting the DAG stays forbidden.

What does work is *edit* on the DAG itself, plus *create* on DAG Runs in general. So my page doesn't offer the obvious one at all. A box that does nothing when you tick it is worse than no box, and I'd just lost a fight with one.

---

## ⏲️ And One That Was Me

With the right permissions in place at last, the test still said `Forbidden`.

I changed something. `Forbidden`. I changed it back. `Forbidden`.

Airflow remembers what you're allowed to do for thirty seconds. My test was making the change and trying the door straight away, and every time it was being judged on its previous life.

I waited half a minute. The role could start its own DAG, could unpause its own DAG, and was turned away from the one next to it.

If you're keeping track, that's the second time in this series that my inability to wait has beaten me.

---

## ✍️ When Someone Scribbles on It

So now my page makes roles, and Airflow really has them. But Airflow also has a roles page of its own. What if an admin (there's one; it's me) goes in there and changes one by hand?

Putting it back automatically sounds responsible. But maybe there was a reason, at 2 AM, with something on fire. A machine that silently undoes what you just did in an emergency is not your friend.

So a role that doesn't match becomes **pending**. Until somebody looks at it, it's left out of every new sign-in. The page shows exactly what was added and what's missing, and gives you two buttons: **Put back**, or **Keep**. Unless what you added is a permission that leads to full control of Airflow. Then there's only the one button.

And there's no timer running in the background, by choice. The check runs when something happens: a role is made, changed, opened, handed to someone, or you press "Check now". Until one of those, a scribble works. I know. I wrote that down too.

One rule from earlier had to go as well. Everywhere else, if you hold several roles in an app, the highest one wins. Custom roles don't have a highest. Is "may edit two DAGs" above or below "may view everything"? Rank them wrong, and giving an administrator an extra role would make them *less* powerful. So in Airflow, all your roles count, and they add up.

---

## 🔌 Connection Refused, Obviously

It went live a little before eight that morning, and the first thing the log had to say was:

```plaintext
connect: connection refused
```

After everything in this series, you can imagine where my mind went.

It was nothing. A brand new service starts out with a placeholder where its image should be, until the automation fills in the real one. It had already been filled in. It just hadn't been applied yet. The pod waited a couple of minutes, got its image, and started.

My message from a few minutes later: "it works now, what is next? what all are left?"

---

## 🧠 What This Taught Me

- **Read it back with a separate request.** The reply to your change is a reply. It isn't the state.
- **Test against the real program where you can.** All three surprises lived in the gap between what Airflow does and what anyone would assume.
- **Keep the admin password away from whatever faces the internet.** Even if that means a second program.
- **When someone edits by hand, show the difference and ask.** They may have had a reason.
- **Before you decide a permission is broken, wait out the cache.**

## 🚀 What's Next

People are done, for now. Next up are the programs: service accounts, so that a script can prove who it is and get a database login that expires, instead of a password that lives in a file until the sun burns out. Postgres goes first. There are nine questions on the table, and I haven't answered one yet. You may recognise the method.

## 💬 Final Thoughts

The series started because I was tired of logging in. Three weeks is about what I'd predicted for automating a job that takes a minute, and I came in under that.

I sign in once now. Everything opens. It takes a minute.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, a cup of tea 🍵, a diary 📔, a hammer 🔨, a receipt 🧾, a passport 🛂, an invitation ✉️, an org chart 🗂️, and a handshake 🤝 that I now double-check.
