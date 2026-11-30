#argocd #notifications #observability

# Extending Argo CD

> [!abstract] What you will learn
> - How notifications are built from services, triggers, templates and subscriptions.
> - How the notifications controller decides when to send, what it remembers and how it fails.
> - How UI extensions and proxy extensions add pages and backends to the Argo CD UI.
> - How deep links, external URLs, badges and UI settings are templated and what they expose.
> - How the web-based terminal opens a shell in a pod, and which checks and credentials apply.

The core of Argo CD syncs and reports, and several smaller features let you connect it to the tools around it. This sub-module covers them: notifications to services such as Slack and GitHub commit statuses, the controller behind them and how to troubleshoot it, UI extensions and proxy extensions, deep links, external URLs and badges, and the web-based terminal. Most of these are configured by administrators and then used by many people, so each chapter also states who must trust whom.

## Reading order

1. [[01 - Notifications]]: how do services, triggers, templates and subscriptions combine, and why can one broken key stop everything?
2. [[02 - Notifications Internals and Troubleshooting]]: when does the controller evaluate an Application, what does it remember, and how do you debug a missing or duplicated message?
3. [[03 - UI Extensions and Proxy Extensions]]: how do you add a tab or a backend to the UI, and which checks does a proxied call pass?
4. [[04 - Deep Links, External URLs, Badges and UI Customization]]: how are links templated, where do external URLs come from, and what does the badge reveal?
5. [[05 - The Web-Based Terminal]]: how does the UI open a shell in a pod, and with whose credential does it run?

Start with chapter 1, then read chapter 2 for the controller's internals and troubleshooting. Chapters 3, 4 and 5 are independent of the notifications chapters and of each other, and can be read in any order. Chapters 3 and 5 both rely on Argo CD RBAC, which the module on projects and RBAC covers in [[02 Argo CD/04 Projects, RBAC and Multi-Tenancy/_landing]].

## You are ready to move on when…

- You can name the four parts of a notification and say who owns each.
- You can explain what `$key` reads in a service option, and what `oncePer` changes in a trigger.
- You can say where the controller keeps its memory of what it has sent, and why a failed send may be retried and a short-lived state missed.
- You can describe how a UI extension is loaded and what access it has in the browser.
- You can list the checks a proxy extension call passes, in order, and say which RBAC resource must be granted by hand.
- You can say which data each deep-link location sees and why tenant-controlled values need encoding.
- You can say what the badge reveals when it is enabled and what it returns when it is disabled.
- You can say what the terminal needs to be enabled, which permissions a user needs, and which credential the exec runs with.

## Module wrap-up

### What changed in your mental model?

Before: notifications, extensions, links and the terminal are conveniences added to the UI. After: each is a configuration surface with its own owner, its own checks and its own failure modes. Notifications are a small controller with a single annotation as memory, extensions run with the user's session or behind a proxy that must scope every answer, and the terminal executes with Argo CD's cluster credential rather than the user's.

### Can you explain this to a teammate?

Explain, in five minutes, what an administrator must decide before turning on one of these features: who may configure it, what each user can then do, and which credential or identity the action really uses.

### What to build next

Read [[03 Argo Rollouts/_landing]] next: it covers progressive delivery with Argo Rollouts, which builds on the Argo CD part you have just finished.

**Next:** [[01 - Notifications]]
