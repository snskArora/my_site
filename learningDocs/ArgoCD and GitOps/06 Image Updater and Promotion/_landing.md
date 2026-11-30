#argocd #image-updater #promotion #supply-chain

# Argo CD Image Updater and promotion

> [!abstract] What you will learn
> - What Argo CD Image Updater does and does not do, how v1.x is configured through the `ImageUpdater` resource, and how one update cycle runs.
> - How it chooses a version with the five update strategies, and where it writes the result with the `argocd` and `git` write-back methods.
> - How it reaches registries, which credential sources it supports, and how registry webhooks and cosign verification fit in.
> - How promotion engines differ in trigger, decision, write and what the reviewer sees, and what Image Updater can and cannot express.
> - How CI-driven commits, the source hydrator (Beta) and Kargo compare, and how the engines combine.
> - Which identities and trust boundaries an operator has to design for, using Argo CD Image Updater v1.5.1.

This module covers Argo CD Image Updater v1.5.1, an `argoproj-labs` project with its own release line, and the wider question of how a new image reaches each environment. It starts with the controller and its update cycle, then covers how versions are chosen and written, how registries are reached and trusted, and ends by comparing promotion engines. Each chapter traces behaviour through the Image Updater source at v1.5.1. The promotion models themselves are defined in [[06 - Environments and Promotion Models]], and the reference architecture is [[02 - Environment Promotion Patterns]].

## Reading order

1. [[01 - Image Updater Architecture]]: what problem does Image Updater solve, what is deliberately out of its scope, what are the parts of an installation, and how does one update cycle run?
2. [[02 - Update Strategies and Write-Back Methods]]: how does a registry's tag list become one candidate, which strategy writes what, and where does the new version go, live on the Application or committed to Git?
3. [[03 - Registries and Authentication]]: which registry endpoint serves an image, where do credentials come from, how do webhooks trigger checks, and what does cosign verification guarantee?
4. [[04 - Promotion Pipelines]]: how do promotion engines differ, what can Image Updater express across environments, and how do CI-driven commits, the source hydrator and Kargo compare?

Chapter 1 gives the model and the update cycle, and the other three build on it. Chapters 2 and 3 follow the two halves of that cycle: choosing and writing a version, and seeing and trusting the registry. Chapter 4 steps back from the tool to the promotion question and compares it with the alternatives. For the source hydrator that chapter 4 builds on, see [[09 - The Source Hydrator]].

## You are ready to move on when…

- You can say what Image Updater changes and what Argo CD still does, and why Argo CD RBAC does not govern its writes.
- You can say why an image is only considered if a running Pod uses it, and what `forceUpdate` changes.
- You can name the five update strategies, say which one writes digests, and say how the tag position of `imageName` is read by each.
- You can say why the `argocd` write-back method is called pseudo-persistent, and what the `git` method commits.
- You can say when you need a `registries.conf` entry, and which credential sources are namespace-scoped.
- You can say why a webhook only triggers a check and never chooses the version, and where the guarantee of cosign verification ends.
- You can state the four questions that tell promotion engines apart, and why Image Updater suits the first environment and pull request mode.
- You can say what the promotion job in a CI-driven design must re-read, and what the `hydrateTo` trap is.

## Module wrap-up

### What changed in your mental model?

Before: Image Updater is a small tool that bumps image tags. After: it is a version-policy controller with its own identity. It reads registries and Secrets, and it writes either to the live Application or to Git. It knows nothing about other environments. Promotion is a wider question with several engines, and the decision ("newest allowed" versus "what staging validated") matters most.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, what happens between CI pushing a new tag and Argo CD deploying it: who notices the tag, how the version is chosen, where it is written, and who deploys it. Then say how you would carry the same change to production.

### What to build next

Read [[07 Architecture Patterns/_landing]] next for the next module, or go back to [[05 Argo Events/_landing]] to see how Argo Events can trigger the promotion job that chapter 4 describes.

**Next:** [[01 - Image Updater Architecture]]
