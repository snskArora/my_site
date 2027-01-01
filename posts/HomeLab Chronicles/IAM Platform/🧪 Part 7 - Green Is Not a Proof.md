#homelab #testing #security #golang #sso

Hey all 👋

My login service contains a function whose entire purpose is to say no.

As an experiment, one round of the security audit taught it to say yes. One word changed in the code: `consent/reject` became `consent/accept`. Then it ran my tests.

Every one of them passed.

Happy to help.

---

## 🙆 The Yes-Man

Let that settle for a second. The service in question, `sso-ui`, is the gate that every login in my homelab has to get through. It turns you away if your account is disabled, or you have no second factor, or you're not on the list. With that one word changed, it lets in everybody, always, and my test suite looks at this and gives it a thumbs up.

It wasn't the only way in. Make a *failed* lookup count as an approval, so that "I couldn't check" means "come on in"? All green.

The coverage report explained it with real economy. The function that says no had been run by the tests this many times:

```plaintext
0.0%
```

I had written tests for everything I wanted to happen. Good person, good password, good app, in you go. Nobody had written the one where the bad person shows up, because I was busy being the good person.

And there was a cherry. I have a script that runs a real login from end to end and finishes with "All checks passed". It printed that when a check had failed. It was less a result than a catchphrase.

---

## 🧱 One Indent to the Left

The yes-man at least had the decency to be my own code. The next one was a fix for a finding from round one.

The finding: after vmauth (the proxy that guards my metrics and logs) has checked your token, it was passing the token and your cookies along to the storage behind it. Storage has no business holding those. So: two lines of config to strip the headers, a syntax check, a pass, a tick in the box.

Round two put an echo server behind vmauth, a small program that just repeats whatever it receives. Here's the same request, with the two lines in the place I'd put them, and then in the right place:

```plaintext
t-user:  backend saw -> {"authorization":"Bearer test-token","cookie":"sso-id=x; sso-access=y"}
t-entry: backend saw -> {"authorization":null,"cookie":null}
```

Same file. Same two lines. One level of indentation apart.

Where I'd put them, vmauth read the lines, found them perfectly well formed, and ignored them. It didn't complain, because nothing was *wrong*. It's like posting a letter in a bin. The letter's fine. The bin's fine.

I had fixed a security finding with a comment that happened to be valid YAML.

---

## 🎭 The Understudy Who Agreed to Everything

You can't test a login service against the real world every time, so the tests use stand-ins: a pretend Kratos that answers the way the real one would. Mine was lovely to work with.

When I built sign-up, the code finished by updating the new account with a small patch operation. The stand-in accepted it. Tests green.

The real Kratos doesn't support that operation. At all. Every single sign-up would've failed, with every test behind it glowing like a Christmas tree. It was caught before release, and no test gets the credit. It was found by reading the Kratos source code.

Of course the stand-in said yes. I wrote it. It knew exactly as much about Kratos as I did, and it shared all my misunderstandings. I'd been rehearsing with an actor who'd only read my half of the script.

---

## 🐢 And Now, the Other Way Round

In fairness to my tests, I once had one that failed when everything was fine.

"The rate limit is not working," I announced, on the night it went live. I'd sent a whole run of requests at the login, one after another, far past the limit. All accepted. I did it again. All accepted.

Was it IPv6? It was surely IPv6. The config got dumped and read line by line, and the limit was sitting right there. Then the same test went straight at the gateway, skipping the trip through Cloudflare, and the limit kicked in on precisely the request it should have.

A rate limit is a bucket that slowly refills. My requests were going out to Cloudflare and back, one at a time, each waiting politely for the one before. By the time the next arrived, the bucket had topped itself up. I was knocking on the door, and then holding it open for myself.

Sent all at once, about half of them bounced. The limit had worked the entire time. The test was too well brought up.

(The IPv6 theory was wrong that night and right by the next one. The audit noticed that the limit only matched IPv4 addresses. Visitors on IPv6 had no limit at all. I had blamed the right suspect for the wrong crime, and let him go. That's fixed as well.)

---

## 🔨 Break It on Purpose

What changed after all this is small and slightly perverse. A test now has to prove it can fail.

- Every "no" that slipped through as a yes now has a test that goes red for it. And I know it does, because the code gets broken on purpose to check.
- The login script now takes away a person's access and expects the next refresh to be *refused*. Being turned away is the pass.
- A config change doesn't count until something behind it has been asked what it actually received.
- New pieces get built against the real program, running in a container on my laptop, whenever I can manage it. [[🛠️ Part 12 - The API That Says Yes|Part 12]] is the story of how much that one paid off.

It's a strange feeling, sabotaging your own code and hoping to see red. But I had it the other way round first, and green was much worse.

---

## 🧠 What This Taught Me

- **Change a no to a yes and run your tests.** It takes two minutes. If nothing goes red, you have decorations.
- **Validated means it parses.** Ask the thing at the far end what it received.
- **A stand-in agrees with you because you wrote it.**
- **Make the failure path the first test you write.** Good users will find the other bugs for you.
- **When a test fails, the test is a suspect too.**

## 🚀 What's Next

The word "audit" has now come up in three posts running. It's time to explain what it was: nine reviewers, ten rounds, a bill of 20 million tokens, and a stopping rule that sounded so reasonable. That's [[🔎 Part 8 - The Audit That Wouldn't End|Part 8]].

## 💬 Final Thoughts

I used to look at a green pipeline the way you'd look at a sleeping baby. Now I look at it the way a parent looks at a *quiet* one.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, a jar 🫙, a cup of tea 🍵, a diary 📔, and a hammer 🔨.
