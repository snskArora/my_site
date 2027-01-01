#homelab #sso #ory #security

Hey all 👋

The first message of this project contained the words "it has to be secure (no compromise)". About an hour later I sent the next big requirement, which was two words long: "ory only".

Those two don't entirely get along. I'd been warned.

---

## 🧳 Why Anyone Would Do This

I was tired of signing in and out of everything, again and again. Grafana had a password. Airflow had another. Metrics and logs had no login at all, just an unspoken agreement that everyone on my LAN is nice.

I wanted one login, one second factor, everything open behind it. I also wanted to know how that works underneath, which ruled out the sensible route of installing a finished product and going to bed.

The warning came straight away. Ory's last open source release was nine months old at the time, and Ory's own docs say that community builds can lag behind the paid ones. With "no compromise" still warm on the page, that's a compromise. It can be reduced. It can't be removed. I kept Ory anyway, and the risk went into the decision log with my name on it.

---

## 🍽️ Two Hours, No YAML

What followed was the least glamorous evening of the whole build: two hours of options, trade-offs and answers, with nothing deployed at the end of it. Planning an identity system is like ordering for a table where half the guests haven't arrived and one of them is a future version of you, who's going to be annoyed.

I did not always take the safe option.

| Question | The cautious answer | What I picked |
| --- | --- | --- |
| Where can you reach the login? | Home network and VPN only | The public internet |
| What gets you in? | GitHub plus a second factor | GitHub **or** a password, both with a second factor |
| How do you send people email? | Don't. Scripts and one-time links | Agreed, which makes me the help desk |
| Who does the plumbing for machine identities? | An existing secrets product | My own code, later |

The first row is the big one. Keeping the login at home is much safer, and it would've left me with a single sign-on I could only use while sitting next to the server. I wanted it from outside. So everything after this had to survive being looked at by strangers.

---

## 🕳️ The Checkbox That Wasn't There

Then the research came back, and the plan met the source code.

I wanted a second factor for everybody. In my head that was a setting: somewhere in Kratos, the part of Ory that knows who people are, there'd be a line called something like `required: true`.

There isn't. Kratos asks for a code from people who have *already set one up*. Someone who never bothered gets waved through, which is a bit like a gym that only checks the memberships of members. And Hydra, the part that issues tokens, doesn't know who people are in the first place.

So the most important rule in the project had no home in either product. It would need code of my own, sitting in the path of every single login.

The same evening turned up a smaller crowd of surprises:

- **Public traffic was skipping my gateway.** The Cloudflare tunnel pointed straight at the apps, so any rule I put on the gateway would've guarded a door nobody used.
- **Airflow keeps a side entrance.** Switch on single sign-on, and an endpoint that trades a password for a token stays right where it was.
- **Groups can't live in your profile.** People can edit their own profile. One visit to the settings page, and anyone could make themselves an admin.

That last one still makes me smile. It's the security equivalent of letting guests write their own names on the cheque.

Out of it came one rule for the build order: nothing goes public behind the new login until the piece that enforces the second factor exists.

---

## 🧊 Ten Days of Nothing

Then I didn't touch it for ten days.

When I came back on 27 December, the architecture document and two guides got written before anything was deployed. They described a system that didn't exist, in the present tense, like a holiday brochure. Each page stayed marked as a draft until the thing on it had really been built and tested.

---

## 🔁 How Much of It Survived

Planning gets sold as the part where you decide. Here's what happened to some of mine within two weeks:

- **"Nobody can create an account."** People can now sign up by invitation.
- **"The stock login pages are fine for version one."** They were replaced, and one of them turned out to be the worst security hole in the project.
- **"All the local names redirect to the new login."** They don't. I talked myself out of that one in a single message.
- **"Keto? Nothing here needs it."** Keto now holds every role there is.

Four confident answers, four reversals. And I still wouldn't give back those two hours, because every reversal was cheap. The options I'd turned down were written next to the one I'd picked, with the drawbacks listed. When reality chose a drawback and hit me with it, I only had to read the next row.

---

## 🧠 What This Taught Me

- **Check whether your most important requirement is a setting.** Mine looked like a checkbox and turned out to be a service.
- **Write down the options you rejected.** That's the half of the decision log you'll need later.
- **Put the drawback next to the choice.** You'll recognise it when it arrives.
- **Draw the traffic before you plan the rules.** Mine was skipping the gateway completely.

## 🚀 What's Next

Before any of this can guard a door, there has to be a door. Next comes the gateway: one laptop, two entrances, and the evening I decided to leave one of them unlocked. That's [[🖥️ Part 2 - One Node, Public Login|Part 2]].

## 💬 Final Thoughts

They say that weeks of coding can save you hours of planning. I did the planning. Then I did the weeks anyway, just better informed about what I was ignoring.

Which decision did you reverse fastest after writing it down? Mine held for ten days and then lasted one message.

Popcorn 🍿, a mirror 🪞, a key 🔑, and a questionnaire 📝.
