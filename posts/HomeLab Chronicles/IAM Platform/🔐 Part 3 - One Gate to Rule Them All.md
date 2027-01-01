#homelab #sso #ory #golang #kubernetes

Hey all 👋

I have one rule for my homelab's login: everybody uses a second factor. No exceptions, including me. Especially me.

I have two products that handle logins. Neither of them will enforce it.

Consent is important. Let me explain.

---

## 🤷 Not My Department

Ory splits the job in two. **Kratos** knows people: accounts, passwords, linked GitHub profiles, authenticator codes, sessions. **Hydra** issues the tokens that apps accept, and knows nobody. When someone shows up, Hydra asks two questions and waits. First: who is this? Kratos answers that one. Second: may this app have their details?

That second question is the consent step. You've seen it as the page that says "SomeApp would like to access your profile", with a button you press without reading.

Put the rule to each of them. Kratos will ask for a code if you've set one up, and if you haven't, it shrugs and lets you in. Hydra has never heard of a second factor. Two professionals, each certain it's the other one's job. I have been in that meeting.

---

## 🚧 The Only Corridor

There were three ways out.

Every app could check for itself, which gives me four places to get it right and four places to forget. I could trust people to enrol on their own, which the options table dismissed in two words: "Not enforcement."

Or I could answer Hydra's second question myself.

Every login, for every app, by every method, goes through consent. It's the one corridor in the building without a side exit. And since all these apps are mine, a page asking "do you, Sanskar, trust Sanskar's Grafana?" protects nobody. The step was standing there empty, already wired into the path of everything. So I put a bouncer in it.

```mermaid
sequenceDiagram
  participant B as Browser
  participant H as Hydra
  participant K as Kratos
  participant S as sso-ui
  B->>H: I'd like to use Grafana
  H->>K: who is this?
  K->>B: password or GitHub, then the code
  K->>H: it's them
  H->>S: may Grafana have their details?
  S->>K: show me the session in this browser
  Note over S: active account? two factors?<br/>allowed in this app?
  S->>H: yes, or not a chance
```

It's called `sso-ui`, it's written in Go, and when everything is fine you never see it. No page, no button. You only meet it when something is wrong. If what's wrong is a missing authenticator app, it sends you off to set one up and then carries on to where you were going.

An app that forgets to say who's allowed in lets in nobody. I have forgotten enough lines of YAML in my life to know which way that default should fall.

---

## 🪶 Ten Megabytes of Suspicion

Anything sitting in the path of every login should be as small as you can make it. Go's standard library, nothing else. An image built from nothing at all, `FROM scratch`, holding one binary of 9,859,196 bytes.

I did ask what the official Ory SDKs would add. I wanted it in megabytes, like a man buying luggage. The answer was 2.8. What really settled it was that the published SDKs were older than the server I was running.

Then came the bit of testing I enjoy, which is being rude to it:

```plaintext
health                                204
consent without a challenge           400
token hook without a key              401
sign-out posted from another site     403
```

And one from earlier that evening, before the bouncer was born. Kratos has an admin API that can change anything about anyone, so it must never be reachable from outside. I tried it from outside and reported back, slightly disappointed: "404 but no identity list."

That was the pass condition. It's hard to feel triumphant about a page that isn't there.

---

## ⏲️ A Bouncer with a Memory Problem

A check at the door has a flaw: it happens at the door. Get in at noon, get fired at one, and nobody comes to find you.

So tokens live for five minutes. When one runs out, the app goes back to Hydra for another, and before Hydra answers, it calls a hook in the same Go service. The bouncer walks over and checks you again:

```go
if !id.Active() {
	refuse("account is disabled")
	return
}
if !id.HasTOTP() {
	refuse("two-step verification was removed")
	return
}
```

Disable an account, or take someone's access away, and their next refresh is refused. And if Kratos can't be reached to ask, nobody gets a token. A bouncer who can't see the list doesn't start guessing.

That function began with two questions: is the account alive, and is it allowed in this app? It looked complete. I want to be clear that I thought it was complete. The second-factor check you see up there was added three days later, and it wasn't even the first thing missing.

---

## 🧾 Twenty-One Things

There was a runbook with everything to try, and I went through the lot. My report, in full: "everything worked, 21 things", followed without a pause by two complaints. Sign-out took me to the login page even when I wasn't signed in. And there was no dark mode.

One of the most sensitive programs I run had passed every check, and I wanted it to match my other websites. Both were fixed the same evening. You have to live with these things.

---

## 🧠 What This Taught Me

- **Find the one step everything passes through, and put the rule there.** Four copies of a rule is four chances to forget it.
- **An empty step in a protocol is free real estate.** Consent was useless for my apps as a question, and perfect as a gate.
- **Make the forgotten case fail closed.** No list of allowed people means no people.
- **Check again after the door.** A login is a moment. Access goes on for hours.

## 🚀 What's Next

With a gate that works, it was time to put something real behind it: metrics and logs, live, on the public internet, at two in the morning. The bouncer did everything right. [[🪲 Part 4 - Four Bugs in an Hour|Part 4]] is about everyone standing behind him.

## 💬 Final Thoughts

There's a whole industry of consent screens that exist to be clicked through. Mine never appears, asks nothing, and may be the only one that means it.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, and a bouncer 🕶️.
