#homelab #sso #ory #security #github

Hey all 👋

To prove that an email address belongs to you, a website sends you an email. You click the link. Everybody knows this one.

I don't have a mail server. I have no intention of having a mail server. I know what happens to people who have mail servers.

I needed verified emails anyway.

---

## 🎟️ No Walk-Ins

The original decision was that nobody could create an account. I'd make them by hand, hand them over, and be the help desk until one of us died.

That lasted until the evening the login first worked, when I asked for the exact opposite: let people sign up, show them at the end that they have no roles, make them set up a second factor on the spot. It reversed two earlier decisions in one message, and came back to me as nine questions.

An open sign-up page on the public internet was never going to happen, though. A sign-up page for a homelab is a fishing net in a swimming pool: you know in advance that whatever you catch, it isn't fish. So, invitations. You get a link. It works for 24 hours, it makes one account, and I can cancel it. It's shown to me once and then never again, because the system itself doesn't keep it.

That left me needing somewhere to store the invitations. A table. Which means a database, for a service whose best feature was not having one.

Except I already had a place that stores people. So an open invitation *is* a person: an account in Kratos, switched off, holding nothing but a hash of the link. It's the coat on the chair that says someone's sitting here. Use the link, and the coat becomes you. Don't, and it expires. No new database.

(I did end up with a database two days later, for something else entirely. But it was a good two days.)

---

## 📭 Proof of Mail, No Mail

Back to the email.

Someone who signs up can type any address they like. `definitely.me@bigcorp.com`. Until it's proven, it's a rumour. And some apps trust that field completely, so an unproven email isn't a detail. It's a way to become somebody else.

I couldn't send a letter. But I realised I know somebody who already had.

GitHub has a mail server. GitHub has emailed you a link, and you've clicked it, years ago probably. And GitHub will tell an app which of your addresses it has verified, if you say it may. So during sign-up you link your GitHub account, and you get a list of your verified addresses to choose from. All of them, not only the main one, because plenty of people would rather not hand their homelab friend their work email.

No typing, no link, no spam folder. I'm verifying your post by asking your neighbour, who's been signing for your parcels since 2014.

If you haven't done that yet and an app needs your email, the door stays shut with a polite note: verify your email first. Apps that don't care about it open as usual.

---

## 🪪 Changing Your Name Costs You Everything

People want to change their usernames. Fine. But in my system the username is what I go by when I decide who gets what. So what happens when `asha` becomes `root-admin-final`?

My answer was short: changing your username means you lose all your roles.

It sounds cruel. It's closer to what happens at a bank. New name, new signature, come in and let us look at you again. Nobody can quietly turn into someone I trust, because the moment they turn, the trust falls off.

Some names aren't available at any price. Anything already in use, obviously. `admin`. `root`. And a few others that I'm keeping to myself.

A new email works along the same lines. It unlinks GitHub, because the old proof was for the old address, and you go and prove the new one.

Then there was the wish I didn't get. If somebody links GitHub and then closes the page without picking an address, the link should be undone. Sensible! Also impossible. A closed tab doesn't say goodbye. The server is left holding the phone, with no way of knowing if you've gone or you're just thinking.

So the tidying up happens the next time you visit. It's the same principle as cleaning the kitchen.

---

## 🙅 Passwords Are Somebody Else's Problem

These are my own pages: sign-in, sign-up, settings, all in the same style as my other sites. That means I built a password form, and the first rule of passwords is not to build a password form.

I still sort of haven't. My page draws the box. When you press the button, the form goes straight to Kratos, and the Go code behind the page never sees what you typed. There's nothing for it to log, leak, or be clever with. The pages also work without any JavaScript, and if you've read [[📜 Part 6 - The Login Page That Kept a Diary|the one about the login page with a diary]], you'll know why I like a page that *can't* do things.

The same idea covers first passwords and forgotten ones. I could make up a temporary password and tell it to you, and then two people know your password. Instead you get a link that works once, for an hour, and you choose your own. Being the help desk is bearable if the help desk never knows anything.

---

## 🎉 Congratulations, You Have Nothing

So you've been invited. You've picked a name, set a password, scanned the QR code, typed the six digits, linked GitHub, chosen an address. It's the most thorough welcome I know how to give.

And at the end, you get a page telling you that you have no roles, that none of the protected apps will open for you, and that you should contact the admin.

It's the admin who invited you. He's probably in the same chat where he sent you the link.

I love that page. It looks like an anticlimax and it's the most important screen in the whole flow, because it keeps two things apart that systems love to mix up: *I know who you are*, and *you may come in*. Signing up answers the first. The second is a separate decision, by a human, on purpose.

A real person has been through the whole thing by now, with a real invitation and a real GitHub address, and it worked.

---

## 🧠 What This Taught Me

- **Having an account and having access are two decisions.** Make them at different times.
- **Borrow proof from someone who already has it.** GitHub verified those emails long before I needed them.
- **Look for a place to store it before you add a place to store it.** An unused invitation is just a person who hasn't arrived.
- **When an identity changes, the trust attached to it should fall off.**
- **You can't detect someone leaving.** Clean up when they come back.

## 🚀 What's Next

"Contact the admin for roles" is a fine sentence, as long as the admin has somewhere to click. All I had was a script, and a list of groups whose names had to match in several files by luck. [[☁️ Part 11 - A Small GCP at Home|Part 11]] is the morning that changed.

## 💬 Final Thoughts

Nightclubs figured this out long ago. Being on the list gets you to the front of the queue, and then a large man still looks at you for a while. The queue is automated now. I'm keeping the large man.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, a cup of tea 🍵, a diary 📔, a hammer 🔨, a receipt 🧾, a passport 🛂, and an invitation ✉️.
