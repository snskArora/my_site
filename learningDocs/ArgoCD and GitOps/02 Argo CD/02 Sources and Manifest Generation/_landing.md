#argocd #repo-server #manifests

# Sources and manifest generation

> [!abstract] What you will learn
> - How the repo server decides which tool renders an Application source.
> - How directories, Jsonnet, Kustomize, Helm and OCI sources behave inside Argo CD.
> - How multiple sources and config management plugins extend rendering.
> - How private repository credentials are stored, matched and used.
> - How the source hydrator commits rendered YAML to a Git branch.

Before Argo CD can diff or sync anything, the repo server has to turn a source into Kubernetes manifests. This sub-module covers that ground: how an Application source is read and which tool renders it, how plain directories and Jsonnet, Kustomize and Helm behave inside Argo CD, how OCI artifacts and multiple sources work, how config management plugins extend rendering, how private repositories get their credentials, and how the source hydrator commits rendered YAML back to Git.

## Reading order

1. [[01 - Application Sources and Tool Detection]]: what is a source, and in what order does the repo server decide which tool renders it?
2. [[02 - Directories and Jsonnet]]: how do plain YAML, JSON and Jsonnet files become manifests, and what do the filters and limits do?
3. [[03 - Kustomize in Argo CD]]: how does Argo CD run Kustomize, and what do the `kustomize` overrides cost?
4. [[04 - Helm in Argo CD]]: why `helm template` only, how do values and hooks map, and why do some charts drift forever?
5. [[05 - OCI Sources]]: how are tags, digests and version constraints resolved, and what must an artifact look like?
6. [[06 - Multiple Sources]]: how do several sources merge, and how do `ref` sources feed values files to a chart?
7. [[07 - Config Management Plugins]]: how does a plugin sidecar render, and how much trust does it get?
8. [[08 - Private Repositories and Credential Templates]]: how are credentials stored, picked and handed to the repo server?
9. [[09 - The Source Hydrator]]: how does Argo CD commit rendered YAML to a branch, and what are the limits?

Start with chapter 1: the later chapters refer back to its detection order. Chapters 2 to 5 each cover one built-in source type and can be read in the order that matches your repositories. Chapter 6 combines sources, chapter 7 adds your own tools, chapter 8 covers the credentials every private source needs, and chapter 9 builds on the rendering described in the rest of the module.

## You are ready to move on when…

- You can list, in order, how the repo server chooses the tool for a source, and say what happens when a built-in tool is disabled.
- You can explain what a `Directory` source includes, ignores and rejects.
- You can say why Kustomize overrides in an Application make it take the repository checkout exclusively.
- You can explain why Argo CD never runs `helm install` and what that changes for hooks, `lookup` and values precedence.
- You can say what an OCI artifact must contain to be extracted, and why a digest is the sync revision.
- You can explain what `$ref/...` value files do in a multi-source Application.
- You can say what a config management plugin receives and which timeout behaviour differs from the docs.
- You can explain how a credential template is matched to a repository and why that matters for tenant isolation.
- You can describe what the source hydrator writes to a branch and why it must never render secrets.

## Module wrap-up

### What changed in your mental model?

Before: an Application points at a folder and Argo CD "applies it", with tools as a detail. After: a source is a location plus at most one rendering tool, chosen by a fixed detection order. Rendering happens in the repo server, depends on what the checkout contains and which credentials the source receives, and is cached by keys that do not cover everything that can change the output.

### Can you explain this to a teammate?

Explain, in five minutes, what happens between "a commit lands in Git" and "the repo server returns manifests": which tool is picked and why, where the credentials come from, and which parts of the output are cached.

### What to build next

Read [[02 Argo CD/03 Sync, Diff and Health/_landing]]: it covers what the controller does with the manifests this sub-module produces.

**Next:** [[01 - Application Sources and Tool Detection]]
