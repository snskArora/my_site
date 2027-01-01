#homelab #airflow #sso #security #ory

Hey all 👋

Say I give a friend access to my Airflow. Say we fall out. I open my shiny new identity system, press the button, and they're gone: no role, no account, no mercy.

With Airflow's defaults, they could carry on using it for thirty days.

Nobody hacks anything. Airflow just doesn't like to bring it up.

---

## 🏝️ A Country with Its Own Passport

Single sign-on comes in two flavours here. Metrics and logs have no idea what a user is, so the gateway handles all of it, and every five minutes it checks that you're still welcome.

Grafana and Airflow are different. They have users and roles of their own, so they speak to the login themselves. You arrive, you prove who you are, and then the app stamps its own passport and sends you through. From that moment on you're its citizen.

"Supports OpenID Connect" tells you how someone gets in. It doesn't say a word about how long they stay, and nobody puts that on the features page, for the same reason restaurants don't advertise how hard it is to get the bill.

I found the thirty days by reading Airflow's code. Once it has signed you in, it renews its own session by itself, cheerfully, without checking with the system that vouched for you. You could be disabled, demoted and deleted upstream, and Airflow would keep topping up your glass.

---

## 🎚️ Pick a Number

So how fast should "removed" mean removed? There were three offers on the table.

| Option | Someone you removed is out within | The catch |
| --- | --- | --- |
| Leave it alone | up to 30 days | It's thirty days |
| Refresh in the background | 5 minutes | A lot of custom code inside someone else's login |
| Send the browser back to the login, silently | 15 minutes | A quick redirect now and then |

I took the last one. Every fifteen minutes, Airflow sends your browser on a short trip to the login system. If you're still signed in and still allowed, you come straight back and never notice. If you aren't, the trip is one way.

It's the cheapest of the honest options. It doesn't try to keep two systems in agreement about you. It makes one of them go and ask.

---

## 🕳️ Every Other Way In

Changing the front door is pointless if you leave the side ones, and Airflow has a few. There are paths that take a username and password directly. There are paths that hand out an API token without ever mentioning the login system. Turning on single sign-on hides the form. It doesn't remove the machinery behind it, which is like taking down the sign and leaving the shop open.

On the public address, four of those paths now answer 404. That cost me personal API tokens from outside the house, which I am being brave about.

Inside the house, I had the reverse problem. Airflow has one kind of login per server. Turn on single sign-on, and the password form vanishes everywhere, including on the local address, which is the one I need on the day the login is broken. ([[🖥️ Part 2 - One Node, Public Login|Part 2]] explains my feelings about that day.)

The neat options were no form at all, or switching single sign-on off in git when I needed to. Picture the second one. The internet is down, the login is down, and my way in is a commit to GitHub.

So there's a small login page of my own that only exists on the local name.

---

## 🏷️ What's in a Name

Airflow looks people up by username. Only by username. That sounds harmless until you remember that in my system people can change theirs.

Suppose someone called `asha` leaves, and a new person picks `asha`. Airflow sees the name, smiles, and hands over the old account with everything attached. So inside Airflow nobody has a nice name. Your username is your account id from the login system: long, ugly, and never given to anyone else.

GitHub gets the same treatment at the front door. People are matched on GitHub's numeric account id, because usernames and email addresses can change hands, and a number doesn't.

My Airflow user list now looks like a shelf of serial numbers. Never has anything that ugly made me feel so safe.

---

## 🙈 Meanwhile, Grafana

I'd been holding up Grafana as the well-behaved one. It refreshes its token every five minutes, like the gateway. So the plan said, confidently, that changing someone's role would reach Grafana within five minutes.

It doesn't. Grafana fetches the new token, which has the new role written right there in it, and doesn't look. It reads your role once, when you sign in, and that's who you are until you sign in again. Take away *all* access, and the refresh is refused, so that part holds. But demote an admin to a viewer, and they're an admin until they next log in.

It's a colleague who opens every email and reads none of them.

So changing a Grafana role now has a second step in the runbook: sign the person out as well. If it only listens at the door, they're going back to the door.

Here's where it all landed, by design:

| What you changed | Metrics and logs | Grafana | Airflow |
| --- | --- | --- | --- |
| Removed them completely | 5 minutes | about 5 minutes | 15 minutes |
| Gave them a different role | 5 minutes | at the next sign-in | 15 minutes |

One login system. One button. Three different meanings of "now".

---

## 🚦 First Contact

The custom login logic had 24 checks against stand-ins, all passing, and after [[🧪 Part 7 - Green Is Not a Proof|Part 7]] you know exactly what I think that's worth. The first time it ran for real was the push to the cluster.

It came up. Sign-in worked. Sign-out worked. The local form was there on the local name. And Grafana has stayed signed in well past the five-minute mark, which I mention because my own first session there lasted about ninety seconds.

What I haven't done is sit and watch a fifteen-minute re-check happen by itself. I know it's meant to. Those are two different sentences, and this project taught me to keep them apart.

---

## 🧠 What This Taught Me

- **Ask every app how long its own session lasts.** Single sign-on covers the arrival. The stay is up to the app.
- **"Removed" needs a number next to it.** Write down the minutes, per app, and for role changes separately.
- **Hiding the password form doesn't close the password endpoint.**
- **Key accounts on an id that never gets reused.** Names and emails move house.
- **A refreshed token is only useful to an app that reads it.**

## 🚀 What's Next

That covers getting people out. I hadn't yet let anyone in. Next comes sign-up: an invitation that works once, and a mail-free way to prove that an email address is yours. It's [[✉️ Part 10 - Invite Only|Part 10]].

## 💬 Final Thoughts

There's an old rule that you can judge a party by how easily guests can leave. Airflow's was the other kind: lovely host, good food, and nobody had thought to mention that the door only opens inwards.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, a cup of tea 🍵, a diary 📔, a hammer 🔨, a receipt 🧾, and a passport 🛂.
