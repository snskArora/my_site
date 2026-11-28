#tooling #neovim

Hey all 👋

This standalone post is long enough to become the description of the page in lists and feeds.

## First Heading

See [[Episode 2 - Second#Lab 1: Health Check|the health check]] and [[Episode 1 - First]].
Same page: [[#Second: Heading]] and [jump](#Second%3A%20Heading).
Markdown link: [ep two](Series%20One/Episode%202%20-%20Second.md#Lab%201%20Health%20Check).
Private: [[::restricted::]] and missing [[Does Not Exist]].
Unsafe: [click](javascript:alert(1)) and <script>alert(1)</script> inline <leader>ff.

## Second: Heading

```bash
[[ $a == $(cmd) ]] && echo "[[not a link]]"
```

Inline `[[also not a link]]` stays.

## Callouts and diagrams

> [!tip] Read the [[Episode 1 - First|first episode]] **first**
> Callouts keep their title and body.

> [!warning]- Folded by default
> Hidden until opened.

```mermaid
flowchart LR
  vault[Vault] --> sync[Sync] --> site[Site]
```
