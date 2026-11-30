#argocd #reference #troubleshooting #observability

# Reference and cheatsheets

> [!abstract] What you will learn
> - Which of the six reference pages answers which kind of lookup question: a command, a manifest field, a configuration key, an annotation or label, a metric, or a field of another Argo project.
> - That the pages target Argo CD v3.6.3 and the pinned versions of Argo Rollouts v1.10.2, Argo Workflows v4.1.7 and Argo Events v1.9.11.
> - That defaults on these pages come from the code at the tag, and that each page lists where the code differs from the official documentation.
> - Where each page points you for the explanation behind a row.
> - How to use the pages together when you debug or review a setup.

This module is the lookup part of the book. It has no concepts to learn and no ending: each page is a set of tables and lists you open when you need one fact. Every row links to the chapter that explains the topic, so a table tells you what a key or flag does and the chapter tells you why. This is the last module of the Argo part; a Flux part will follow later.

## The reference pages

1. [[01 - argocd CLI Cheatsheet]]: reach for it when you need a command or flag. It groups the `argocd` commands by task, lists global flags, environment variables and the shared Application flags, and covers the `argocd admin` commands that talk to Kubernetes directly.
2. [[02 - Application and AppProject Field Reference]]: reach for it when you write or review an Application or AppProject manifest. It lists every field of `Application.spec` and `AppProject.spec` with its type, default and effect, and the nested types and the `operation` field.
3. [[03 - Configuration Keys Reference]]: reach for it when you tune or debug Argo CD itself. It lists every key of `argocd-cm`, `argocd-cmd-params-cm`, `argocd-rbac-cm` and `argocd-secret` with the default the code applies when the key is absent.
4. [[04 - Annotations and Labels Reference]]: reach for it when a resource, Application, Secret or ConfigMap carries a key you do not recognise, or when you need to know which key to set. It covers the Argo CD keys, the Helm and Kubernetes keys Argo CD interprets, finalizers, and the keys that Rollouts, Workflows and Events write or read.
5. [[05 - Argo CD Metrics Reference]]: reach for it when you build a dashboard or an alert. It lists the metrics per component, the port each one is served on, the flags that add or remove series, and the shared metric families.
6. [[06 - Rollouts, Workflows and Events Quick Reference]]: reach for it when you work with the other three Argo projects. It lists their kinds, the spec fields and defaults you look up most, everyday commands, controller flags, ports and metrics.

## How to use these pages

- Start from the question, not the page order: command or flag goes to 01, manifest field to 02, Argo CD setting to 03, annotation or label to 04, metric to 05, other Argo projects to 06.
- Trust the row over memory: defaults on these pages come from the code at the pinned tag, not from the example manifests or blog posts.
- Check the "differs" section of a page when a row contradicts the official documentation: pages 03, 04 and 05 each have a section that lists where the code and the documentation disagree.
- Follow the chapter link in a row when the value alone is not enough: the page says what a key does, the chapter explains when to use it and what goes wrong.
- Look at the version before you copy a value: the pages describe the pinned versions, so check your own version against them.
- Combine pages for one task: for example, use 05 to find a metric, 03 to find the key that configures the component that exports it, and 01 to find the command that inspects the Application.

## Module wrap-up

### What to build next

This is the last module of the Argo part. A Flux part will follow later, as the book's root landing states. Until then, go back to [[08 Security and Threat Models/_landing]] to review the threat models, or start the reference pages with the CLI cheatsheet.

**Next:** [[01 - argocd CLI Cheatsheet]]
