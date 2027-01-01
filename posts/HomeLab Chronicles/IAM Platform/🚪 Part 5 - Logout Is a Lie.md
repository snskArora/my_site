#homelab #sso #ory #security #debugging

Hey all 👋

The sign-out button on my homelab works. I tested it. I clicked it, I was signed out, I ticked the box.

If I'd gone to make a cup of tea first, it wouldn't have.

---

## 🏨 Checking Out Is Not Leaving

Signing in is one event. You prove who you are, and doors open.

Signing out is a rumour. It starts at the front desk and has to reach every floor. In my setup, one login leaves pieces of itself all over the place: a session at Kratos, which knows people; tokens from Hydra, which issues them; cookies that Envoy keeps for each app behind the gateway; and sessions inside Grafana and Airflow, which are their own little countries.

Press the button, and one of those goes away. The others find out when they find out.

So far I have got this wrong three times, in three different ways. Worst one in the middle.

---

## 1️⃣ The Button That Did One Thing

About an hour after metrics and logs went live, I filed this report (lightly tidied):

> after logging in I can open both logs and metrics, but after logging out I can still open both the UIs

Nothing was broken, in the sense that every part was doing its job. Kratos had ended my session. But Envoy had its own cookies, with a refresh token inside that's good for a whole day. And Hydra doesn't cancel refresh tokens when you sign out. Every five minutes Envoy asked for a fresh token, and every five minutes a hook in my own Go service was consulted: is this account alive? Is it allowed in this app?

Yes, and yes. I was alive. I was allowed. I was also gone, and nobody had thought to ask about that.

So the apps would've stayed open for up to a day after I'd left, like a hotel room where the key card works until midnight no matter when you checked out.

The fix was a third question. Each token now remembers which session it was born from, and the hook asks Kratos whether that session still exists. Signed out? Then the next refresh is refused, and within five minutes the door is shut.

It went live the same night, and sign-out got a tick in the box. Done.

---

## 2️⃣ The Button That Worked for Five Minutes

Two days later, a security audit came back with an odd one. There's a second way to sign out: from inside an app. Visit `/logout` on metrics, and it's supposed to end your whole session, everywhere. I had tested that as well.

It worked. For exactly five minutes after you signed in. After that it did nothing useful, forever.

Here's the mechanism, and I'd like you to appreciate how neat it is. When you log in, Hydra puts a session id in your token, a claim called `sid`. When an app wants to sign you out, it hands that token back, and Hydra looks at the `sid` to see whose session to end. No `sid`, no sign-out.

Hydra writes it in once, at login. Then, at every refresh, it calls my hook, and whatever my hook answers **replaces** all the extra claims in the token. All of them. My hook was very carefully returning groups, and session, and everything I'd thought of. I hadn't thought of `sid`, because I had never put it there.

So my own code, the piece I built to make sign-out work, was quietly rubbing out the one field that sign-out needs. First refresh: five minutes in.

Now look at my test again. Sign in, click around, sign out. Who waits five minutes in the middle of testing a logout button? It's a ten-second job. The bug had the perfect hiding place, which was just past the end of my patience.

The fix came with a comment for whoever comes next:

```go
// The answer replaces all of Hydra's own extra claims. Without sid, an app cannot sign the person out.
if sid, _ := req.Session.IDToken.Claims.Extra["sid"].(string); sid != "" {
	out.IDToken["sid"] = sid
}
```

---

## 3️⃣ The Button That Still Doesn't

And one I haven't fixed.

Leave a metrics tab alone for long enough and its last token expires. Now visit `/logout` there. Envoy would love to tell Hydra who's leaving, but the only proof it had of who you are has gone stale. So it clears its own cookies, for that one app, and considers the matter closed.

The sign-out on the login page itself always works, whatever state the apps are in. So that's the one I use, and the other one is on the list. Two out of three isn't a bad score, unless the subject is locks.

---

## 🙃 Meanwhile, in the Opposite Direction

There was also a version where you get signed out without leaving.

When Kratos can't read its database, and you ask it "is this person signed in?", it doesn't say "I don't know". It says no. So for as long as Postgres was having a moment, my page could look a perfectly signed-in person in the eye and tell them they were a stranger.

Now a "no" gets a follow-up question, to find out whether Kratos means it.

Between them, those four cover the whole square: signed out but still in, signed in but told you're out. I hadn't realised logout had a full set to collect.

---

## ⏳ The Test I Should've Written

Everything above comes down to one step I left out:

1. Sign in, open an app.
2. **Wait until the first token has expired and been replaced.**
3. Sign out.
4. Wait for one more refresh.
5. Try to get back in.

It's boring. It takes over ten minutes, nearly all of it sitting still, and no human being will do it by hand twice. Which is the argument for making a machine do it: the machine doesn't mind, and it won't tell itself that ten seconds is basically the same thing.

---

## 🧠 What This Taught Me

- **Login happens in one place. Logout has to happen everywhere.** List every copy of the session before you call it done.
- **Tie tokens to the session they came from.** "Is this account okay?" and "is this person still here?" are different questions.
- **When your answer replaces something, find out what was in it.** I erased a field I never knew existed.
- **Test on the far side of every timer.** If a token lives five minutes, minute six is where the truth is.
- **"I can't tell" must never come out as "no".**

## 🚀 What's Next

That audit deserves a proper introduction, and it makes one in [[📜 Part 6 - The Login Page That Kept a Diary|Part 6]], where its very first finding involves a login page, a log file, and a decision I was rather proud of.

## 💬 Final Thoughts

These days I respect the websites that say "for your security, please close all browser windows". I used to think that was laziness. It's the most honest line in the industry: we did our part, and we have no idea who else you told.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, and a cup of tea 🍵, to be drunk before testing.
