#homelab #security #audit #ai #sso

Hey all 👋

"Keep running fresh audits until two in a row find nothing."

That was my instruction, and I was pleased with it. It's clean. It's measurable. It sounds like something a serious person would say.

It never happened. Ten rounds, and we didn't get two in a row. We didn't get one.

---

## 💀 So Are You Done?

The auditors were AI agents. That matters here, because they're the reason an audit every few hours was possible at all, and the reason it came with a meter running. They could read everything and change nothing. Every round started fresh, with no memory of the last, so no reviewer could decide that something had "probably been looked at already".

I let the first wave go and went to bed.

The next day I typed: "So are you done? I don't see anything running."

They were done, in the sense that they were dead. The whole pack had gone in at full effort and hit my usage limit in under twenty minutes. 2.9 million tokens, and not one finding, because they'd all been saving their reports for the end.

So I ran it again. It died again. 2.2 million more.

Before the audit had told me a single thing about my security, it had spent five million tokens teaching me about batch jobs. Write your results down as you go. I know this. I make *other people's* software do this.

The version that lived was humbler: nine reviewers, each with one narrow patch, a budget, and orders to save every finding to disk the moment it was found. It also had one rule that I still like. Every reviewer had to say what it did **not** look at.

---

## 📉 Sixty-Five and Falling, Mostly

Then it worked, and I briefly missed when it didn't.

| Round | Findings | The one I remember |
| --- | --- | --- |
| 1 | 65 | The login page writing down [[📜 Part 6 - The Login Page That Kept a Diary\|everyone's session cookies]] |
| 2 | 25 | A round 1 fix that [[🧪 Part 7 - Green Is Not a Proof\|did nothing]] |
| 3 | 24 | One I'm not describing, because it's still open |
| 4 | 19 | My tests, unable to tell yes from no |
| 5 | 16 | Any website open in a browser at home could read my metrics and logs |
| 6 | 7 | The sign-out that [[🚪 Part 5 - Logout Is a Lie\|died after five minutes]], courtesy of my own code |
| 7 | 9 | Nothing above "low". Hope. |
| 8 | 6 | Two of the best finds of the whole audit. So much for hope. |
| 9 | 4 | A disaster recovery command that named the wrong repo |

Round ten ran into the usage limit with four of its nine areas finished, and still managed to find something.

Round 8 is the one that broke my spirit. Seven rounds deep, the count is falling, severity is down to "low", and I can practically smell the finish. Then it turns out that Grafana's own metrics page was open to the internet. 1,478,075 bytes of it, with the version number and login counts, for anyone who asked.

And then the kubelet, the agent that runs on every Kubernetes node. Mine wasn't checking permissions, so any pod's token could have been used to run commands inside any other pod. That one I knew about. I'd found it in November and filed it under "after everything else is finished", which was a fair call for a cluster full of dashboards. Since then I had moved everyone's second-factor secrets into a database it could reach, and hadn't gone back to read the label on the shelf.

Neither of those is in the login system. I'd asked for someone to check the new lock, and eight rounds in they wandered past the lock and leaned on the wall. Both are fixed now.

---

## 🧮 The Price of One More

About 20.2 million tokens went into all this, dead runs included. The nine rounds that finished used 13.1 million of them.

But the average hides the good bit. Round 1 cost about 19,000 tokens per finding. Round 9 cost about 418,000.

It's like picking blackberries. The first bowl fills itself. By the end you're upside down in a hedge, bleeding, for one berry, and it's not even a good one.

And the hedge keeps growing. My stopping rule had quietly assumed a system that holds still. But every round produced fixes, every fix was new code, and new code is where new findings come from. Round 2 found a broken fix from round 1. Round 6 found a bug introduced by a feature. "Until two in a row find nothing" only works if you stop touching it, and if you could stop touching it, you wouldn't need the audit.

There was a proposal on the table after round 5 for a softer rule: stop after two rounds in a row with nothing worse than low. I never answered it. On the numbers, we wouldn't have met that one either.

---

## 🛑 Permission to Stop

On 30 December I called it off. The fresh rounds, at least: from then on only the changes would get checked.

My reasoning, with the typos taken out: "fresh audits are taking too many tokens."

I'd love to dress that up. I could tell you the curve had flattened, or that the later findings had drifted away from the login and into the recovery documents, and both would be true. But those are the reasons I found afterwards. I stopped because the meter was running.

After that came three passes over the remaining changes. The first found three slips in the documentation. The next two found nothing.

Two in a row, nothing! The rule was met!

It was not met. Those passes were done by the same hands that had made the changes. That's marking your own exam and being delighted by the handwriting. It went into the notes exactly like that, so that no future version of me can find "two clean passes" in a file and feel good about it.

---

## 🧾 What I Actually Bought

So is it secure?

I don't know, and neither do the nine rounds. What they can tell me is what they looked for, where, and what they found. A falling count could mean there's less to find. It could also mean the same kind of reviewer keeps looking in the same kind of place.

A few things are still open. They're written down, and they'll get a post too, in the past tense.

What I did get for my 20 million: one critical hole closed, one door I didn't know was a door, one I'd been walking past since November, a test suite with a spine, and a list of everything I decided to live with. The list may be the best of them. Before the audit, I had the same risks. I just didn't have them in writing.

---

## 🧠 What This Taught Me

- **Save findings as they're found.** A report that only exists at the end doesn't exist if there's no end.
- **Decide what you'll spend before you decide when you'll stop.** A rule with no budget in it isn't finished.
- **"Until it finds nothing" needs a target that holds still.**
- **Ask reviewers what they didn't look at.** Silence about an area isn't good news about it.
- **Checking your own fix is useful. Don't count it as a review.**

## 🚀 What's Next

With the audit parked, the build could go on: Grafana first, then Airflow. Grafana behaved. Airflow, it turned out, has a very long memory for friends and no interest in hearing that you've fallen out. [[🕒 Part 9 - Thirty Days in Airflow|Part 9]] is about getting someone to leave.

## 💬 Final Thoughts

I went in hoping to be told that I was finished. What I got was a very expensive way of learning that nobody can tell you that, and a receipt.

Have you ever had a stopping rule that actually stopped you? I'm collecting them. Mine ran out of tokens first.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, a cup of tea 🍵, a diary 📔, a hammer 🔨, and a receipt 🧾.
