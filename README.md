# sanskararora.in

Source of [sanskararora.in](https://sanskararora.in): a home page and a blog built from Obsidian notes, served from a homelab Kubernetes cluster behind a Cloudflare Tunnel.

| Module | What it is | Docs |
|---|---|---|
| [site/](site/) | Astro static site, its nginx image and local tooling | [site/README.md](site/README.md) |
| [worker/](worker/) | Cloudflare Worker that shows a fallback page when the homelab is down | [worker/README.md](worker/README.md) |
| [.github/workflows/](.github/workflows/) | CI: build, test, image, deploy, cache purge, dev.to copies | [wiki.md](wiki.md#pipeline) |

Related code that lives elsewhere: the vault sync (in the private Obsidian vault, `.github/sync/`) and the Kubernetes manifests (in the `lab` repo, `apps/homelab/exposed_sites`, `charts/exposed-site` and `apps/homelab/goatcounter`).

Full documentation: [wiki.md](wiki.md).
