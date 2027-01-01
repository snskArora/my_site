#homelab #sso #envoy #victoriametrics #debugging

Hey all 👋

At 01:57 on a Monday morning I pushed the commit that put my metrics and logs on the public internet, behind the new login.

By 03:10 they worked.

This post is about the seventy-three minutes in the middle. There were four bugs in there, standing in a queue, and each one was hiding the next.

---

## 🪪 Bug One: Right Form, Wrong Counter

Apps get registered with Hydra, the part of Ory that issues tokens, through a little controller. You describe the app in git, the controller tells Hydra. Except the controller had opinions about its own authority:

```plaintext
cannot list resource "oauth2clients" ... at the cluster scope
```

I had given it rights in one namespace, on purpose. It was asking for the whole cluster. And I'd told it which namespace to use! The Helm chart has an option for exactly that, and the chart dutifully passes it along as a command-line flag.

This version of the controller doesn't read the flag. It reads an environment variable called `NAMESPACE`. The chart was filling in the form perfectly and handing it in at the wrong counter.

One environment variable later, the apps were registered. Scoreboard: **1 down**. That left the easy part, where I log in and look at graphs.

---

## 🚷 Bug Two: Valid, and Refused

I opened the metrics page. Login, password, code, redirect, all of it lovely. And then:

```plaintext
Unauthorized
```

Same for logs.

There are two bouncers on this route. Envoy checks the token first, then a proxy called vmauth checks it again and decides which paths you get. Envoy was happy. vmauth was not, and all it would say on the subject was a counter, `invalid_auth_token`, going up by one every time I tried. It's hard to argue with a number.

I read the source of vmauth, then of the library it uses for tokens, then of Envoy's filter. Nothing. The token was fine. Everybody who looked at the token agreed that it was fine, except for the one whose opinion counted.

So on went a debug option, `-logInvalidAuthTokens`. I had it on good authority that this prints the reason and never the token, and the config got a helpful comment saying so, in case future me worried:

```yaml
# Log why a token was refused (never the token itself).
- -logInvalidAuthTokens
```

It worked beautifully. There was the reason, right there in the log line. I copied the line, pasted it into a chat, and had it gently pointed out to me what I'd just pasted.

The token. The entire token.

That comment is in my git history for good. It is the most confident sentence in the whole repository.

(It was a five-minute token with no email address in it. Before it died, it got to do one useful thing: it went into a local copy of vmauth, where it reproduced the problem on demand. Then it was wiped, and so was the option.)

---

## 📜 The Optional Field

And the reason itself?

```plaintext
jwt token for user "metrics-all" has no `vm_access` claim and `default_vm_access_claim` is not configured
```

`vm_access` is vmauth's own little extra, a claim that says which tenant you belong to. I don't have tenants. I have me. The documentation calls the claim optional, so my tokens didn't carry it.

The code has a different idea of optional. Either the token brings the claim, or the config supplies a default. Neither, and you're out. It's optional the way trousers are optional at a wedding: nobody mentions it on the invitation, and then you're standing outside.

The config check could've warned me. I'd run it. `-dryRun` read the file, found every brace in its place, and had no comment.

```yaml
- name: metrics-all
  jwt:
    default_vm_access_claim:
      metrics_account_id: 0
      metrics_project_id: 0
```

Two zeros, on every rule. **2 down.** The page opened.

---

## 🚪 Bug Three: The One I Found by Leaving

The page was up, and I did what anyone does with a new door. I went out and tried to come back in.

I signed out on the login page, went back to metrics, and there it all was, still open. Logs too. I had left the building and my desk was still taking calls.

This one is bigger than it looks, and it came back twice more on later days wearing different coats, so [[🚪 Part 5 - Logout Is a Lie|it gets its own post]]. That night it took one new check in the login service. **3 down.**

---

## 🕸️ Bug Four: It's Not Your Wi-Fi

Now I could log in, stay in, and properly leave. I typed a query into the metrics page:

```plaintext
JSON.parse: unexpected end of data
```

That's the browser telling you it expected an answer and got silence. It looks exactly like a bad connection, and for a moment that's what it was: my laptop, my Wi-Fi, the usual suspects.

But a query never really fails at the thing that complains about it. vmauth works from a list of permitted paths, and mine said `/api/v1/query`. The page was calling `/prometheus/api/v1/query`. VictoriaMetrics answers on both, for old times' sake. My list knew about one, so the other got a 404 with nothing in it, and JavaScript tried to read the nothing.

I'd written the guest list without once watching who actually turned up.

**4 down**, at ten past three. My closing statement for the night: "queries work now, let's move on to step 5".

---

## 🧅 Why They Came One at a Time

None of those four had anything to do with the others. A flag nobody reads, a claim that's only optional on paper, a session that outlives its owner, a path with a prefix. Four layers, four unrelated mistakes.

But I could only ever see the outermost one. Until apps were registered, no login could start. Until a login finished, no token could be refused. Until the page opened, I couldn't sign out of it, and until I'd stopped poking at sign-out, I had no reason to run a query. Every fix felt like the last one, because each time the error actually *changed*, and a new error at two in the morning feels a lot like progress.

It is progress. It's just not a percentage.

---

## 🧠 What This Taught Me

- **Read where the program reads its settings, not where the chart writes them.**
- **"Optional" in the docs is a claim about the code.** The code gets the final word.
- **Try a debug flag with a fake secret first.** I had a comment saying it was safe, and the comment was wrong.
- **Build an allow list from what the client really sends.** Open the network tab, use the page, write down what it asks for.
- **When the error changes, you've fixed something.** You haven't fixed everything.

## 🚀 What's Next

Bug three. One kind of sign-out got fixed that night. There was another kind, which had already been tested and had already passed. It passed because of how impatient I am. That's [[🚪 Part 5 - Logout Is a Lie|Part 5]].

## 💬 Final Thoughts

Some people keep a swear jar. I'm considering one for the word "never" in code comments. At a rupee a time, I could have bought the dell a new bootloader.

Popcorn 🍿, a mirror 🪞, a key 🔑, a questionnaire 📝, a brick 🧱, a bouncer 🕶️, and a jar 🫙.
