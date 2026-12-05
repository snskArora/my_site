#iam-ory #labs

# Lab 00 - Environment setup

> [!abstract] What you will learn
> - Which tools every later lab needs, which exact versions this book was run with, and a script that checks your machine against that list.
> - How to install a pinned k3d release and verify its SHA-256 checksum before it runs, including the one trap in k3d's checksum file.
> - How to create, stop, start and delete a local k3d cluster without ever touching your default kube context, so a lab command can never land on a real cluster.
> - Why rootless Podman and rootless Docker cannot run k3s until the `cpuset` cgroup controller is delegated, how to fix it (two options), and how to diagnose it from the logs.
> - How to check Kubernetes manifests and Helm charts against a real API server even on a machine where pods cannot run.
> - How to run the supporting cast: Compose with Mailpit for email, the `step` CLI and PyJWT for token work, a `uv`-managed Python environment, the Ory v26.2.0 binaries and images, and headless Chrome with a throwaway profile.

## Objective

At the end of this lab you have a machine on which every later lab runs as written: a container engine, a k3d cluster called `iam-lab` that you can switch off when you are not studying, Helm, Compose, Go, Python, the token tools, a local mail catcher, the Ory binaries, and a browser you can drive from a script. You also have a habit that matters more than any tool: every Kubernetes command in this book names its own kubeconfig file, so nothing a lab does can reach a cluster you care about.

> [!danger] Never let a lab command use your default kube context
> If your laptop has a kubeconfig for a real cluster (a homelab, a work cluster), a plain `kubectl apply` or `helm install` goes to whichever context is current. Every script in this lab passes `--kubeconfig` (or sets `KUBECONFIG`) to a file inside the lab folder and refuses to continue if that file points anywhere other than `127.0.0.1` on the lab port. The k3d commands are run with `--kubeconfig-update-default=false --kubeconfig-switch-context=false`, so k3d never writes to `~/.kube/config`. Keep that discipline when you improvise.

## Prerequisites

- A Linux x86-64 machine (the captured runs used Debian 13 with systemd 257, an AMD Ryzen 7 7445HS with 12 CPUs). macOS and Windows work for most labs through Docker Desktop or Podman machine, but the commands here are written for Linux.
- Administrator access (`sudo`) for one step: enabling a container engine that can run k3s.
- About 3 GB of free disk space for container images. The k3s, k3d, Ory (including the reference UI), Keycloak and Polis images together are about 2 GB.
- Network access to GitHub, Docker Hub, `ghcr.io`, PyPI and `k8s.ory.sh` the first time you run each script.
- Reading: none required. If containers or Kubernetes are new to you, read only the "Architecture" section first and come back.

## What you will set up

| Tool | Version used in this book | Used for | How it was pinned |
|---|---|---|---|
| Go | 1.27.4 | All services, APIs and CLIs in the labs (standard library plus the Ory Go SDK) | `go version` |
| Python | 3.13.5 | Scripts, token tooling, SCIM clients | `python3 --version` |
| uv | 0.11.23 | Creating Python virtual environments when `python3 -m venv` is unavailable | `uv --version` |
| curl, openssl, jq | 8.14.1, 3.5.6, 1.7 | Raw HTTP, certificates, JSON | `--version` |
| Google Chrome | 148.0.7778.178 | Browser behaviour, driven headless from scripts | `google-chrome --version` |
| Docker or Podman | Docker 29.6.1 or Podman 5.4.2, Docker Compose v5.2.0 | Containers and Compose | `docker --version`, `podman --version` |
| kubectl | v1.37.0 | Talking to the lab cluster | `kubectl version --client` |
| Helm | v4.2.3 | Installing the Ory charts | `helm version --short` |
| k3d | v5.9.0, released 2026-06-02 | Local Kubernetes: k3s (a small Kubernetes distribution) running inside containers | Pinned SHA-256 (below) |
| k3s image | `rancher/k3s:v1.35.10-k3s1`, released 2026-11-03 | The Kubernetes version inside k3d; same minor version (1.35) as the homelab's MicroK8s | Docker Hub tag |
| Mailpit | `axllent/mailpit:v1.33.1`, released 2026-11-07 | Catching the emails Kratos sends (verification, recovery) | Image tag, same as [[14 - Running and Debugging Kratos]] |
| step CLI | `smallstep/step-cli:0.31.0`, released 2026-09-25 | Keys, certificates and JWTs from the command line | Image tag |
| PyJWT, cryptography | 2.15.1, 50.0.2 | Verifying tokens in Python | `uv pip install` with exact versions |
| Ory Kratos, Hydra, Keto, Oathkeeper | v26.2.0, built from source with SQLite and the version stamped in | Identity, OAuth 2.0, permission and gateway servers in Modules 04 to 06 (the labs also run Keto and Oathkeeper from images) | `demos/build-ory.sh` |
| Ory images | `oryd/{kratos,hydra,keto,oathkeeper}:v26.2.0`, `boxyhq/jackson:26.2.0` (Polis) | Keto, Oathkeeper and Polis labs; Kubernetes labs | Image tags |

`step` is Smallstep's command-line tool for keys, X.509 certificates and JSON Web Tokens (JWTs, signed JSON tokens; [[11 - JWT Anatomy]]). Mailpit is a fake mail server: it accepts email over SMTP (the Simple Mail Transfer Protocol) and shows it in a web inbox and a REST API instead of delivering it. PyJWT is the most widely used Python JWT library. uv is a fast Python package and environment manager from Astral.

## Architecture

```mermaid
flowchart LR
    subgraph Host["Your machine (trust boundary: only you)"]
        Scripts["Lab scripts, curl, kubectl, helm"]
        KCFG["iam-lab.kubeconfig in the lab folder"]
        Default["~/.kube/config (never read or written by labs)"]
        Ory["kratos and hydra binaries (demos/bin)"]
        Chrome["Headless Chrome, throwaway profile"]
        subgraph Engine["Docker or Podman engine"]
            LB["k3d-iam-lab-serverlb: 127.0.0.1:23600 API, 127.0.0.1:23680 HTTP"]
            Server["k3d-iam-lab-server-0: k3s v1.35.10"]
            Mail["Mailpit: 127.0.0.1:23625 SMTP, 127.0.0.1:23626 web"]
        end
    end
    Scripts -->|"--kubeconfig"| KCFG
    KCFG -->|"https://127.0.0.1:23600"| LB
    LB --> Server
    Scripts -->|"SMTP and REST"| Mail
    Chrome -->|"app.example.com mapped to 127.0.0.1"| Ory
    Scripts -.-x|"refused by the guard"| Default
```

Everything listens on `127.0.0.1` only. k3d runs each Kubernetes node as a container and puts a small proxy container (the "server load balancer") in front of the API server and the HTTP ingress. The lab scripts talk to the API through a kubeconfig file in the lab folder. Browser labs map the book's example hostnames (`app.example.com`, `auth.example.com`, `evil.example`) to `127.0.0.1` with Chrome's `--host-resolver-rules` instead of editing `/etc/hosts`, so nothing on your machine changes.

### Ports

This lab uses only ports 23600 to 23699:

| Port | What |
|---|---|
| 23600 | k3d cluster API server |
| 23680 | k3d HTTP ingress (Traefik, bundled with k3s) |
| 23601, 23603 | Throwaway API-only k3s container and the diagnosis cluster |
| 23610 | Chrome smoke-test page |
| 23625, 23626 | Mailpit SMTP and web/API |

Later labs state their own ports. If a port is taken on your machine, every script accepts an environment variable to move it (`API_PORT`, `HTTP_PORT`, `SMTP_PORT`, `WEB_PORT`, `WWW_PORT`).

All files for this lab are in `demos/06-labs/lab-00-environment/`.

## Step 1: check what you have

`check-tools.sh` prints every tool's version and checks the three things that most often break a lab machine. It installs nothing and talks to no cluster.

```bash
#!/usr/bin/env bash
# Prints the version of every tool the labs use and checks the three things that most often break a lab
# machine: Python venv support, the container engine, and cgroup delegation for rootless k3d.
# Read-only: it installs nothing and never talks to a Kubernetes cluster.
set -u
cd "$(dirname "$0")"
ok()   { printf '  %-22s %s\n' "$1" "$2"; }
miss() { printf '  %-22s MISSING (%s)\n' "$1" "$2"; }
ver() { # name command...
  local n=$1; shift
  if command -v "$n" >/dev/null 2>&1; then ok "$n" "$("$@" 2>&1 | head -1)"; else miss "$n" "see Lab 00"; fi
}

echo "== Tools"
ver go            go version
ver python3       python3 --version
ver uv            uv --version
ver curl          curl --version
ver openssl       openssl version
ver jq            jq --version
ver google-chrome google-chrome --version
ver docker        docker --version
ver podman        podman --version
ver helm          helm version --short
ver kubectl       kubectl version --client
ver k3d           k3d version

echo "== Python virtual environments"
if python3 -c 'import ensurepip' 2>/dev/null; then ok "python3 -m venv" "available"
else ok "python3 -m venv" "NOT available (no ensurepip; install python3-venv, or use: uv venv)"; fi

echo "== Ory v26.2.0 binaries (demos/build-ory.sh)"
BIN=${ORY_BIN:-../../bin}
for c in kratos hydra; do
  if [ -x "$BIN/$c" ]; then ok "$c" "$("$BIN/$c" version 2>&1 | grep -i '^version' | tr -s '\t ' ' ')"
  else miss "$c" "run demos/build-ory.sh"; fi
done

echo "== Container engine"
if [ -n "${DOCKER_HOST:-}" ]; then ok "DOCKER_HOST" "$DOCKER_HOST"; else ok "DOCKER_HOST" "(unset: default /var/run/docker.sock)"; fi
if docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  ok "engine" "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}} server {{.Server.Version}}' 2>/dev/null)"
  ok "engine type" "$(docker version --format '{{(index .Server.Components 0).Name}}' 2>/dev/null) (Docker reports 'Engine', Podman 'Podman Engine')"
  docker info --format '{{.CgroupVersion}}' >/dev/null 2>&1 && ok "cgroup version" "v$(docker info --format '{{.CgroupVersion}}' 2>/dev/null)"
else
  ok "engine" "NOT reachable (start Docker, or: systemctl --user start podman.socket and export DOCKER_HOST)"
fi

echo "== cgroup delegation (only matters for rootless Podman or rootless Docker)"
UNIT=/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service
if [ -r "$UNIT/cgroup.controllers" ]; then
  C=$(cat "$UNIT/cgroup.controllers")
  ok "delegated controllers" "$C"
  case " $C " in *" cpuset "*) ok "rootless k3d" "cpuset delegated: OK";; *) ok "rootless k3d" "cpuset NOT delegated: k3s will fail with 'failed to find cpuset cgroup (v2)'";; esac
else
  ok "delegated controllers" "(no systemd user slice found)"
fi

echo "== Kubernetes safety"
ok "KUBECONFIG" "${KUBECONFIG:-(unset: kubectl would use ~/.kube/config)}"
ok "default context" "$(kubectl config current-context 2>/dev/null || echo none) (labs never use it; they pass their own kubeconfig)"
```

Run it (Podman users first point the Docker CLI at Podman's socket, see step 2):

```bash
export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock   # Podman only
ORY_BIN=/path/to/ory/bin ./check-tools.sh                         # ORY_BIN only if not in demos/bin
```

Output (Debian 13, rootless Podman 5.4.2 through its Docker-compatible socket, captured 2026-11-29; two runs identical):

```text
== Tools
  go                     go version go1.27.4 linux/amd64
  python3                Python 3.13.5
  uv                     uv 0.11.23 (x86_64-unknown-linux-gnu)
  curl                   curl 8.14.1 (x86_64-pc-linux-gnu) libcurl/8.14.1 OpenSSL/3.5.6 zlib/1.3.1 brotli/1.1.0 zstd/1.5.7 libidn2/2.3.8 libpsl/0.21.2 libssh2/1.11.1 nghttp2/1.64.0 nghttp3/1.8.0 librtmp/2.3 OpenLDAP/2.6.10
  openssl                OpenSSL 3.5.6 7 Apr 2026 (Library: OpenSSL 3.5.6 7 Apr 2026)
  jq                     jq-1.7
  google-chrome          Google Chrome 148.0.7778.178 
  docker                 Docker version 29.6.1, build 8900f1d
  podman                 podman version 5.4.2
  helm                   v4.2.3+g43e8b7f
  kubectl                Client Version: v1.37.0
  k3d                    k3d version v5.9.0
== Python virtual environments
  python3 -m venv        NOT available (no ensurepip; install python3-venv, or use: uv venv)
== Ory v26.2.0 binaries (demos/build-ory.sh)
  kratos                 Version: master
  hydra                  Version: v26.2.0
== Container engine
  DOCKER_HOST            unix:///run/user/1000/podman/podman.sock
  engine                 linux/amd64 server 5.4.2
  engine type            Podman Engine (Docker reports 'Engine', Podman 'Podman Engine')
  cgroup version         v2
== cgroup delegation (only matters for rootless Podman or rootless Docker)
  delegated controllers  cpu memory pids
  rootless k3d           cpuset NOT delegated: k3s will fail with 'failed to find cpuset cgroup (v2)'
== Kubernetes safety
  KUBECONFIG             (unset: kubectl would use ~/.kube/config)
  default context        microk8s (labs never use it; they pass their own kubeconfig)
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Tools.** Everything is present. The Docker CLI is installed, but the server behind it is Podman 5.4.2: the CLI only speaks an API, and Podman implements a Docker-compatible one.
- **Python.** Debian ships Python without the `ensurepip` module unless you install `python3-venv` (on Debian 13, `python3.13-venv`), so `python3 -m venv` fails. `uv venv` creates environments without it. Use whichever you have; the labs show the `uv` form.
- **`kratos Version: master`.** This is not a wrong checkout. The binary was built from the `v26.2.0` tag, but Kratos's version string is a variable with the default `"master"` (`Version` in `driver/config/buildinfo.go`), and only builds that pass `-ldflags "-X github.com/ory/kratos/driver/config.Version=..."` overwrite it: Ory's release builds (`.docker/Dockerfile-build`, `.goreleaser.yml`) and, since this output was captured, `demos/build-ory.sh`. Hydra's source build reports `v26.2.0`. To confirm which tag you built, run `git -C demos/src/kratos describe --tags`; it prints `v26.2.0`. The official image reports `v26.2.0` (step 7).
- **cgroup delegation.** This machine's user session may control only the `cpu`, `memory` and `pids` controllers. k3s needs `cpuset` too, so the k3d cluster cannot start here. Step 2 explains what that means and how to fix it.
- **Default context `microk8s`.** This machine has a real cluster configured. That is exactly why every lab script carries its own kubeconfig.

## Step 2: a container engine that can run k3s

k3d needs a Docker-compatible engine. Two kinds exist, and the difference decides whether k3s can start:

- **Rootful**: the engine runs as root (the classic Docker daemon, or Podman run with `sudo`). It can create any cgroup it likes, so k3s starts.
- **Rootless**: the engine runs as your user (rootless Podman, the default for Podman, or Docker's rootless mode). Its containers can only use the Linux control groups (cgroups, the kernel feature that limits and accounts CPU, memory and other resources per process group) that systemd has *delegated* to your user session. The kubelet inside k3s needs the `cpuset` controller (which pins processes to CPUs) among others.

k3d's own documentation for v5.9.0 says "Podman support is experimental" and, for rootless Podman: "By default, a non-root user can only get memory controller and pids controller to be delegated. To run properly we need to enable CPU, CPUSET, and I/O delegation" ([k3d docs: Using Podman instead of Docker, at the v5.9.0 tag](https://github.com/k3d-io/k3d/blob/v5.9.0/docs/usage/advanced/podman.md)). The captured output above shows a machine in exactly that state, plus `cpu`.

Pick one option.

### Option A: rootful Docker

If Docker Engine is installed, start it and use it directly:

```bash
sudo systemctl enable --now docker
docker version --format '{{.Server.Version}}'      # should print the server version
unset DOCKER_HOST                                  # make sure the CLI is not pointed at Podman
```

Running `docker` without `sudo` needs your user in the `docker` group. Docker's documentation is blunt about what that means: "The docker group grants root-level privileges to the user" ([Docker Engine post-installation steps](https://docs.docker.com/engine/install/linux-postinstall/)). On a single-user lab machine that is a reasonable trade; on a shared machine it is not.

### Option B: rootless Podman with `cpuset` delegated

This keeps containers unprivileged and fixes the missing controller for every user on the machine. The steps come from the Rootless Containers project's cgroup v2 guide, which k3d's documentation links to:

```bash
sudo mkdir -p /etc/systemd/system/user@.service.d
cat <<EOF | sudo tee /etc/systemd/system/user@.service.d/delegate.conf
[Service]
Delegate=cpu cpuset io memory pids
EOF
sudo systemctl daemon-reload
```

The guide adds: "Delegating cpuset requires systemd 244 or later. After changing the systemd configuration, you need to re-login or reboot the host. Rebooting the host is recommended" ([rootlesscontaine.rs: Enabling CPU, CPUSET, and I/O delegation](https://rootlesscontaine.rs/getting-started/common/cgroup2/#enabling-cpu-cpuset-and-io-delegation)). Check `systemctl --version` first (Debian 13 has 257). After you log back in, start Podman's user socket and point the Docker CLI and k3d at it:

```bash
systemctl --user enable --now podman.socket
export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock
export DOCKER_SOCK=/run/user/$(id -u)/podman/podman.sock    # k3d reads this one; cluster.sh sets it for you
cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers
```

The last line should now include `cpuset` and `io`. Put the two `export` lines in your shell profile so every terminal gets them.

> [!tip] A desktop service can steal `cpuset`
> k3d's Podman page notes that if you still see a missing `cpuset` error after delegating, stopping the user unit `xdg-document-portal.service` (`systemctl --user stop xdg-document-portal.service`) has fixed it for some users, with a link to the systemd issue.

> [!info] Standard versus implementation
> Nothing here is a Kubernetes standard. cgroup delegation is a systemd feature, `DOCKER_SOCK` is a k3d setting, and the `cpuset` requirement is k3s's. Other local distributions (kind, minikube) have their own rootless caveats.

## Step 3: install k3d

`install-k3d.sh` downloads one release asset, checks its SHA-256 against a value pinned in the script *and* against the release's own `checksums.txt`, and only then installs it into `~/.local/bin` (make sure that directory is on your `PATH`):

```bash
#!/usr/bin/env bash
# Installs k3d v5.9.0 (linux/amd64) into ~/.local/bin after verifying its SHA-256 against a pinned value
# and against the release's own checksums.txt. Downloads go to a new temporary folder that is deleted afterwards.
set -euo pipefail
cd "$(dirname "$0")"
VERSION=v5.9.0
ASSET=k3d-linux-amd64
PINNED=06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0
DEST=${K3D_DEST:-$HOME/.local/bin}
DL=$(mktemp -d -p .)
trap 'rm -rf "$DL"' EXIT

curl -sSfL -o "$DL/$ASSET" "https://github.com/k3d-io/k3d/releases/download/$VERSION/$ASSET"
curl -sSfL -o "$DL/checksums.txt" "https://github.com/k3d-io/k3d/releases/download/$VERSION/checksums.txt"
PUBLISHED=$(awk -v a="_dist/$ASSET" '$2==a {print $1}' "$DL/checksums.txt")
ACTUAL=$(sha256sum "$DL/$ASSET" | cut -d' ' -f1)
echo "pinned    $PINNED"
echo "published $PUBLISHED  (checksums.txt, entry _dist/$ASSET)"
echo "actual    $ACTUAL"
[ "$ACTUAL" = "$PINNED" ] && [ "$ACTUAL" = "$PUBLISHED" ] || { echo "checksum mismatch: not installing"; exit 1; }
mkdir -p "$DEST"
install -m 0755 "$DL/$ASSET" "$DEST/k3d"
echo "installed $DEST/k3d"
"$DEST/k3d" version
```

Output (captured 2026-11-29):

```text
pinned    06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0
published 06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0  (checksums.txt, entry _dist/k3d-linux-amd64)
actual    06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0
installed ~/.local/bin/k3d
k3d version v5.9.0
k3s version v1.35.5-k3s1 (default)
```

### Reading the output

- The three hashes agree. The pinned value was recorded on 2026-11-29 from the [v5.9.0 release](https://github.com/k3d-io/k3d/releases/tag/v5.9.0) (published 2026-06-02); GitHub's release API lists the same `sha256:06d8f25b…` digest for the `k3d-linux-amd64` asset.
- **The trap:** k3d's `checksums.txt` names files with a build-folder prefix (`06d8…  _dist/k3d-linux-amd64`). The usual `grep k3d-linux-amd64 checksums.txt | sha256sum -c` therefore fails with `_dist/k3d-linux-amd64: No such file or directory`, and a stricter `grep '  k3d-linux-amd64$'` matches no line at all, so `sha256sum` reports "no properly formatted checksum lines found". Either failure tempts people to skip the check. Compare the hash value instead, as the script does.
- A checksum from the same server as the binary only proves the download was not corrupted. The pinned value in the script is what protects you against a release being replaced later.
- k3d v5.9.0 starts k3s v1.35.5 by default. The lab pins `v1.35.10-k3s1` instead (step 4), the newest 1.35 patch on 2026-11-29 and the same minor version as the homelab.

> [!warning] Trap: `curl | bash` installers
> k3d's README offers `curl -s https://raw.githubusercontent.com/k3d-io/k3d/main/install.sh | bash` (optionally with `TAG=` to choose a version). It works, but the script itself comes from the `main` branch at the moment you run it, and you cannot review what ran. A pinned binary and a checksum make the lab reproducible.

## Step 4: create the lab cluster

`cluster.sh` wraps the k3d commands so that the kubeconfig always lives in the lab folder and every `kubectl` call is guarded:

```bash
#!/usr/bin/env bash
# Manages the lab k3d cluster without touching your default kube context.
#   ./cluster.sh create | smoke | status | stop | start | delete
# The kubeconfig lives in this folder (iam-lab.kubeconfig, git-ignored). Every kubectl call passes it
# explicitly and refuses to run unless it points at the lab API port on 127.0.0.1.
set -u
cd "$(dirname "$0")"
CLUSTER=${CLUSTER:-iam-lab}
API_PORT=${API_PORT:-23600}
HTTP_PORT=${HTTP_PORT:-23680}
K3S_IMAGE=${K3S_IMAGE:-docker.io/rancher/k3s:v1.35.10-k3s1}
KCFG=$PWD/$CLUSTER.kubeconfig
case "${DOCKER_HOST:-}" in unix://*) export DOCKER_SOCK=${DOCKER_HOST#unix://};; esac

kc() {
  local server
  server=$(kubectl --kubeconfig "$KCFG" config view -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null)
  [ "$server" = "https://127.0.0.1:$API_PORT" ] || { echo "refusing: $KCFG points at '${server:-nothing}'"; exit 1; }
  kubectl --kubeconfig "$KCFG" "$@"
}

case "${1:-}" in
create)
  k3d cluster create "$CLUSTER" --image "$K3S_IMAGE" --api-port "127.0.0.1:$API_PORT" -p "127.0.0.1:$HTTP_PORT:80@loadbalancer" \
    --kubeconfig-update-default=false --kubeconfig-switch-context=false --wait --timeout 180s || exit 1
  k3d kubeconfig write "$CLUSTER" --output "$KCFG" --overwrite >/dev/null
  chmod 600 "$KCFG"
  echo "kubeconfig: $KCFG"
  kc get nodes -o wide
  ;;
smoke)
  kc apply -f smoke.yaml
  kc -n lab00 rollout status deployment/whoami --timeout 120s || exit 1
  for _ in $(seq 1 30); do
    curl -sf -H 'Host: whoami.lab.localhost' "http://127.0.0.1:$HTTP_PORT/" >/dev/null && break; sleep 2
  done
  curl -s -H 'Host: whoami.lab.localhost' "http://127.0.0.1:$HTTP_PORT/" | grep -E '^(Hostname|Host|X-Forwarded-For|X-Real-Ip):'
  kc delete namespace lab00 --wait=false
  ;;
status) k3d cluster list; [ -f "$KCFG" ] && kc get nodes 2>/dev/null ;;
stop)   k3d cluster stop "$CLUSTER" ;;
start)  k3d cluster start "$CLUSTER" --wait --timeout 180s && kc get nodes ;;
delete) k3d cluster delete "$CLUSTER"; rm -f "$KCFG" ;;
*) echo "usage: $0 create|smoke|status|stop|start|delete"; exit 2 ;;
esac
```

What each `create` flag does:

| Flag | Why |
|---|---|
| `--image docker.io/rancher/k3s:v1.35.10-k3s1` | Pins the Kubernetes version instead of taking k3d's built-in default |
| `--api-port 127.0.0.1:23600` | The API server is reachable only from this machine, on a known port |
| `-p "127.0.0.1:23680:80@loadbalancer"` | Publishes the cluster's HTTP ingress (Traefik) on `127.0.0.1:23680` |
| `--kubeconfig-update-default=false --kubeconfig-switch-context=false` | k3d does not touch `~/.kube/config` or your current context |
| `--wait --timeout 180s` | Return only when the server is ready, and roll back if it is not ready in 3 minutes |

After creating the cluster, `k3d kubeconfig write … --output "$KCFG"` writes the credentials to `iam-lab.kubeconfig` in the lab folder (git-ignored, mode 600). Always pass `--output`: the command's own help says its default output comes "from $KUBECONFIG or ~/.kube/config".

Run it:

```bash
./cluster.sh create
```

On a machine with rootful Docker or a delegated rootless Podman, the command finishes with the kubeconfig path and one node, `k3d-iam-lab-server-0`, in the `Ready` state.

> [!warning] Not captured on the author's machine: cgroup delegation
> The successful `create`, the node listing, the smoke test in step 5 and `./cluster.sh start` were **not** captured while writing, because the author's machine runs rootless Podman without `cpuset` delegated (step 1) and the Docker daemon was stopped. What follows is what really happened there, and the diagnosis. Everything that does not need a running pod (k3d itself, the API server, `kubectl`, server-side validation, Helm) was captured in step 5 against an API-only k3s container.

Output on the author's machine (`CLUSTER=u31-lab`, rootless Podman 5.4.2, captured 2026-11-29; a second run was identical apart from timings):

```text
INFO[0001] portmapping '127.0.0.1:23680:80' targets the loadbalancer: defaulting to [servers:*:proxy agents:*:proxy]
INFO[0001] Prep: Network
INFO[0001] Created network 'k3d-u31-lab'
INFO[0001] Created image volume k3d-u31-lab-images
INFO[0001] Starting new tools node...
INFO[0002] Creating node 'k3d-u31-lab-server-0'
INFO[0003] Starting node 'k3d-u31-lab-tools'
INFO[0004] Creating LoadBalancer 'k3d-u31-lab-serverlb'
INFO[0005] Using the k3d-tools node to gather environment information
INFO[0006] HostIP: using network gateway 10.89.0.1 address
INFO[0006] Starting cluster 'u31-lab'
INFO[0006] Starting servers...
INFO[0006] Starting node 'k3d-u31-lab-server-0'
ERRO[0186] Failed Cluster Start: Failed to start server k3d-u31-lab-server-0: Node k3d-u31-lab-server-0 failed to get ready: error waiting for log line `k3s is up and running` from node 'k3d-u31-lab-server-0': stopped returning log lines: context deadline exceeded
ERRO[0186] Failed to create cluster >>> Rolling Back
INFO[0186] Deleting cluster 'u31-lab'
INFO[0186] Deleting cluster network 'k3d-u31-lab'
INFO[0186] Deleting 1 attached volumes...
FATA[0186] Cluster creation FAILED, all changes have been rolled back!
```

### Reading the output

- Everything up to "Starting node 'k3d-u31-lab-server-0'" worked through Podman's Docker-compatible API: the network, the image volume, the tools node and the load balancer were created. k3d is not the problem.
- k3d then waits for the log line `k3s is up and running` from the server container. It never came, and after the 180-second timeout k3d rolled everything back. The message tells you *that* k3s did not start, not *why*. For the why, keep the containers and read their log.

### Diagnosing a failed start

`diagnose-k3d.sh` creates the cluster again with `--no-rollback`, prints the k3s log lines at level fatal or error, tries the kubeconfig and lifecycle commands on the broken cluster, deletes everything, and checks that your default kubeconfig did not change:

```bash
#!/usr/bin/env bash
# When ./cluster.sh create fails: creates the cluster again without rollback, shows why the k3s server
# did not come up, exercises list/stop/delete on the broken cluster, and removes everything it made.
set -u
cd "$(dirname "$0")"
CLUSTER=${CLUSTER:-iam-lab-diag}
API_PORT=${API_PORT:-23603}
K3S_IMAGE=${K3S_IMAGE:-docker.io/rancher/k3s:v1.35.10-k3s1}
case "${DOCKER_HOST:-}" in unix://*) export DOCKER_SOCK=${DOCKER_HOST#unix://};; esac
trap 'k3d cluster delete "$CLUSTER" >/dev/null 2>&1' EXIT
strip() { sed -E 's/\x1b\[([0-9;]*)m//g'; }

DEFAULT_KCFG=${KUBECONFIG:-$HOME/.kube/config}
BEFORE=$(sha256sum "$DEFAULT_KCFG" 2>/dev/null | cut -c1-12)
echo "== k3d cluster create $CLUSTER --no-rollback --timeout 60s"
k3d cluster create "$CLUSTER" --image "$K3S_IMAGE" --api-port "127.0.0.1:$API_PORT" --no-rollback --timeout 60s \
  --kubeconfig-update-default=false --kubeconfig-switch-context=false 2>&1 | strip | grep -E 'ERRO|FATA|Starting node' | sed -E 's/ from node .*//; s/ +$//'
echo "== k3s server log: lines at level fatal or error"
docker logs "k3d-$CLUSTER-server-0" 2>&1 | grep -E 'level=(fatal|error)' | sort -u -t'"' -k4,4 | cut -c1-200
echo "== container state"
docker ps -a --filter "name=k3d-$CLUSTER" --format '{{.Names}} {{.Status}}' | sort
echo "== k3d cluster list"
k3d cluster list 2>&1 | strip | grep -E "^NAME|^$CLUSTER "
echo "== k3d kubeconfig write $CLUSTER --output tmp.diag.kubeconfig"
k3d kubeconfig write "$CLUSTER" --output "$PWD/tmp.diag.kubeconfig" --overwrite 2>&1 | strip | grep . | sed -E "s/^ERRO\[([0-9]+)\]/ERRO/; s/ from container '[0-9a-f]+.*//; s/: Error response from daemon.*//"
[ -s tmp.diag.kubeconfig ] || echo "no kubeconfig written"
[ -s tmp.diag.kubeconfig ] && echo "server in the written file: $(kubectl --kubeconfig tmp.diag.kubeconfig config view -o jsonpath='{.clusters[0].cluster.server}'), current-context: $(kubectl --kubeconfig tmp.diag.kubeconfig config current-context)"
rm -f tmp.diag.kubeconfig
echo "== k3d cluster stop $CLUSTER"
k3d cluster stop "$CLUSTER" 2>&1 | strip | grep -oE '(Stopping|Stopped).*' | sed 's/ *$//' | awk '!seen[$0]++'
docker ps -a --filter "name=k3d-$CLUSTER" --format '{{.Names}} {{.Status}}' | sed -E 's/\(([0-9]+)\).*/(\1)/' | sort
echo "== k3d cluster delete $CLUSTER"
k3d cluster delete "$CLUSTER" 2>&1 | strip | grep -oE '(Deleting|Successfully).*' | sed 's/ *$//' | awk '!seen[$0]++'
AFTER=$(sha256sum "$DEFAULT_KCFG" 2>/dev/null | cut -c1-12)
[ "$BEFORE" = "$AFTER" ] && echo "default kubeconfig ($DEFAULT_KCFG): unchanged" || echo "default kubeconfig CHANGED"
echo "containers left: $(docker ps -a --filter "name=k3d-$CLUSTER" -q | wc -l)"
```

Output (`CLUSTER=u31-diag`, captured 2026-11-29; two runs identical apart from timestamps and timings):

```text
== k3d cluster create u31-diag --no-rollback --timeout 60s
INFO[0003] Starting node 'k3d-u31-diag-tools'
INFO[0007] Starting node 'k3d-u31-diag-server-0'
ERRO[0066] Failed Cluster Start: Failed to start server k3d-u31-diag-server-0: Node k3d-u31-diag-server-0 failed to get ready: error waiting for log line `k3s is up and running`
FATA[0066] Cluster creation FAILED, rollback deactivated.
== k3s server log: lines at level fatal or error
time="2026-11-29T16:59:38Z" level=fatal msg="Error: failed to find cpuset cgroup (v2)"
== container state
k3d-u31-diag-server-0 Up 59 seconds
k3d-u31-diag-serverlb Created
== k3d cluster list
NAME       SERVERS   AGENTS   LOADBALANCER
u31-diag   1/1       0/0      true
== k3d kubeconfig write u31-diag --output tmp.diag.kubeconfig
ERRO error getting loadbalancer config from k3d-u31-diag-serverlb: runtime failed to read loadbalancer config '/etc/confd/values.yaml' from node 'k3d-u31-diag-serverlb'
ERRO failed to get kubeconfig for cluster 'u31-diag': runtime failed to pull kubeconfig from node 'k3d-u31-diag-server-0': docker failed to copy path '/output/kubeconfig.yaml'
no kubeconfig written
== k3d cluster stop u31-diag
Stopping cluster 'u31-diag'
Stopped cluster 'u31-diag'
k3d-u31-diag-server-0 Exited (143)
k3d-u31-diag-serverlb Created
== k3d cluster delete u31-diag
Deleting cluster 'u31-diag'
Deleting cluster network 'k3d-u31-diag'
Deleting 1 attached volumes...
Successfully deleted cluster u31-diag!
default kubeconfig (~/.kube/config): unchanged
containers left: 0
```

### Reading the output

- **The cause:** `level=fatal msg="Error: failed to find cpuset cgroup (v2)"`. k3s checks the cgroup controllers available to it at start-up and exits when `cpuset` is missing, which matches the `cpu memory pids` delegation reported in step 1.
- **The container still says `Up`, and `k3d cluster list` says `1/1` servers.** The k3s process died, but the container's entrypoint kept running. Container status and k3d's server count tell you whether containers run, not whether Kubernetes is healthy. Only the API (`/readyz`) or a `Ready` node tells you that.
- **No kubeconfig.** k3d copies the kubeconfig from `/output/kubeconfig.yaml` in the server container, a file k3s writes when it starts. k3s never started, so `k3d kubeconfig write` had nothing to copy. The load balancer container was never started either, so it has no configuration file.
- **Stop and delete work on a broken cluster.** `stop` stopped the server container (exit code 143 is 128 + 15, the `SIGTERM` signal), and `delete` removed the containers, the network and the image volume. Use them freely.
- **Your default kubeconfig did not change.** The script compares a SHA-256 hash of `~/.kube/config` before and after. This is the property you want from every lab script.

After fixing delegation (step 2), run `./cluster.sh create` again.

## Step 5: smoke test

`smoke.yaml` deploys a tiny HTTP server that echoes the request back, a Service and an Ingress routed by host name:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: lab00
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: whoami
  namespace: lab00
spec:
  replicas: 1
  selector:
    matchLabels:
      app: whoami
  template:
    metadata:
      labels:
        app: whoami
    spec:
      automountServiceAccountToken: false
      containers:
        - name: whoami
          image: docker.io/traefik/whoami:v1.12.0
          ports:
            - containerPort: 80
          resources:
            requests:
              cpu: 10m
              memory: 16Mi
            limits:
              memory: 32Mi
---
apiVersion: v1
kind: Service
metadata:
  name: whoami
  namespace: lab00
spec:
  selector:
    app: whoami
  ports:
    - port: 80
      targetPort: 80
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: whoami
  namespace: lab00
spec:
  rules:
    - host: whoami.lab.localhost
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: whoami
                port:
                  number: 80
```

```bash
./cluster.sh smoke
```

On a working cluster this waits for the Deployment to roll out, then sends a request through the whole path (host port 23680, k3d's load balancer, Traefik, the Service, the pod) and prints the `Hostname`, `Host` and forwarding headers that `whoami` echoes back, then deletes the namespace. `automountServiceAccountToken: false` is a habit worth forming now: a pod that never calls the Kubernetes API should not carry a credential for it ([[02 - Kubernetes ServiceAccount Tokens]]).

> [!warning] Not captured on the author's machine
> `./cluster.sh smoke` needs a running pod, so it could not be run on the author's machine (cgroup delegation, see step 4). No output is shown rather than an invented one.

### Checking manifests and charts without a node

You can still validate everything above the pod level against a real API server. `api-check.sh` runs only the k3s control plane (`--disable-agent`: no kubelet, so no `cpuset` needed) in one container, then uses `kubectl` and Helm against it with a kubeconfig and Helm home folders inside the lab folder:

```bash
#!/usr/bin/env bash
# Fallback check for machines where k3d cannot start a kubelet (for example rootless Podman without cpuset
# delegation). Runs only the k3s control plane (--disable-agent) in one container, then checks that kubectl
# and Helm work against it. Pods cannot run here (there is no node); everything else in the API can be used.
# KUBECONFIG and the Helm home folders point into this folder and are deleted at the end.
set -u
cd "$(dirname "$0")"
NAME=${NAME:-lab00-k3s}
PORT=${PORT:-23601}
IMAGE=${K3S_IMAGE:-docker.io/rancher/k3s:v1.35.10-k3s1}
HYDRA_CHART_SHA=1e6010e009f4ac8535623b2c4a9ae46cb8c81ec237a55ad45b3caa32bbaeb010
rm -rf tmp.*
export KUBECONFIG=$PWD/tmp.kubeconfig
export HELM_CONFIG_HOME=$PWD/tmp.helm/config HELM_CACHE_HOME=$PWD/tmp.helm/cache HELM_DATA_HOME=$PWD/tmp.helm/data
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1; rm -rf tmp.*; }
trap cleanup EXIT

docker rm -f "$NAME" >/dev/null 2>&1
docker run -d --name "$NAME" --privileged -p "127.0.0.1:$PORT:6443" "$IMAGE" server --disable-agent \
  --disable=traefik,metrics-server,local-storage,servicelb,coredns --tls-san=127.0.0.1 >/dev/null || exit 1
for _ in $(seq 1 90); do docker exec "$NAME" kubectl get --raw /readyz >/dev/null 2>&1 && break; sleep 1; done
docker exec "$NAME" cat /etc/rancher/k3s/k3s.yaml | sed "s#https://127.0.0.1:6443#https://127.0.0.1:$PORT#" > tmp.kubeconfig
SERVER=$(kubectl config view -o jsonpath='{.clusters[0].cluster.server}')
[ "$SERVER" = "https://127.0.0.1:$PORT" ] || { echo "refusing to continue: kubeconfig points at '$SERVER'"; exit 1; }
for _ in $(seq 1 30); do kubectl get serviceaccount default -n default >/dev/null 2>&1 && break; sleep 1; done

echo "== 1. API server"
echo "server:  $SERVER"
echo "readyz:  $(kubectl get --raw /readyz)"
kubectl version -o json | python3 -c 'import sys,json; d=json.load(sys.stdin); print("client: ", d["clientVersion"]["gitVersion"]); print("server: ", d["serverVersion"]["gitVersion"])'
echo "nodes:   $(kubectl get nodes --no-headers 2>/dev/null | wc -l) (control plane only)"

echo "== 2. Server-side dry run of the k3d smoke test manifest (the namespace must exist first)"
kubectl create namespace lab00 >/dev/null
kubectl apply --dry-run=server -f smoke.yaml 2>&1 | grep -v 'last-applied-configuration' | sed 's/^/  /'

echo "== 3. Apply it for real"
kubectl apply -f smoke.yaml >/dev/null 2>&1
sleep 5
kubectl get deploy,svc,ingress,pods -n lab00 --no-headers 2>&1 | awk '{print "  " $1, $2, $3}'
kubectl get pods -n lab00 -o jsonpath='{range .items[*]}  pod status: {.status}, nodeName: "{.spec.nodeName}"{"\n"}{end}'

echo "== 4. Helm: Ory Hydra chart 0.65.0 (sha256 checked) installed without waiting for pods"
curl -sSfLo tmp.hydra-0.65.0.tgz https://k8s.ory.sh/helm/charts/hydra-0.65.0.tgz || exit 1
echo "$HYDRA_CHART_SHA  tmp.hydra-0.65.0.tgz" | sha256sum -c --quiet && echo "  chart sha256 OK"
kubectl create namespace auth >/dev/null
helm install hydra tmp.hydra-0.65.0.tgz -n auth -f ../../07-ops/09-kubernetes/values-hydra-defaults.yaml >/dev/null || exit 1
helm list -n auth -o json | python3 -c 'import sys,json; [print("  release", r["name"], r["chart"], "app", r["app_version"], r["status"]) for r in json.load(sys.stdin)]'
kubectl get deploy,svc,secret -n auth --no-headers 2>/dev/null | awk '{print "  " $1}' | sort
for _ in $(seq 1 20); do [ -n "$(kubectl get pods -n auth --no-headers 2>/dev/null)" ] && break; sleep 1; done
echo "  pods: $(kubectl get pods -n auth --no-headers 2>/dev/null | awk '{print $3}' | sort | uniq -c | xargs)"
```

The Hydra values file is the one from [[09 - Running Ory on Kubernetes]], and the chart checksum is the one that chapter's demo (`demos/07-ops/09-kubernetes/helm-lifecycle.sh`) pins.

Output (`NAME=u31-k3s`, rootless Podman, captured 2026-11-29; two runs identical apart from the Service's cluster IP and the pod name suffix, which are random):

```text
== 1. API server
server:  https://127.0.0.1:23601
readyz:  ok
Warning: version difference between client (1.37) and server (1.35) exceeds the supported minor version skew of +/-1
client:  v1.37.0
server:  v1.35.10+k3s1
nodes:   0 (control plane only)
== 2. Server-side dry run of the k3d smoke test manifest (the namespace must exist first)
  namespace/lab00 configured (server dry run)
  deployment.apps/whoami created (server dry run)
  service/whoami created (server dry run)
  ingress.networking.k8s.io/whoami created (server dry run)
== 3. Apply it for real
  deployment.apps/whoami 0/1 1
  service/whoami ClusterIP 10.43.90.85
  ingress.networking.k8s.io/whoami <none> whoami.lab.localhost
  pod/whoami-59979b5c99-9xqmc 0/1 Pending
  pod status: {"phase":"Pending","qosClass":"Burstable"}, nodeName: ""
== 4. Helm: Ory Hydra chart 0.65.0 (sha256 checked) installed without waiting for pods
  chart sha256 OK
  release hydra hydra-0.65.0 app v26.2.0 deployed
  deployment.apps/hydra
  secret/hydra
  secret/sh.helm.release.v1.hydra.v1
  service/hydra-admin
  service/hydra-public
  pods: 1 Pending
```

### Reading the output

- **The API works through Podman.** A k3s server without its agent starts fine under rootless Podman: `readyz: ok`, server `v1.35.10+k3s1`, zero nodes.
- **The version-skew warning is real.** The Kubernetes version skew policy says "kubectl is supported within one minor version (older or newer) of kube-apiserver" ([Kubernetes version skew policy](https://kubernetes.io/releases/version-skew-policy/)). kubectl 1.37 against a 1.35 server is outside that. Everything in this lab worked, but if you hit odd behaviour, use a kubectl 1.36 binary or start k3d with `K3S_IMAGE=docker.io/rancher/k3s:v1.36.6-k3s1` (released 2026-11-03). The book stays on 1.35 because the homelab runs MicroK8s 1.35.
- **Server-side dry run validates against the real API.** Every object in `smoke.yaml` passed the API server's schema and admission checks without being stored. Unlike `--dry-run=client`, this needs a server, and it needs the namespace to exist: the first version of this script ran the dry run before creating `lab00` and got `namespaces "lab00" not found` for every namespaced object, because a dry run does not create the namespace for the later documents in the same file.
- **Applying for real creates every object, and the pod stays `Pending` with no node and no conditions.** Deployments, Services and Ingresses are API objects; only pods need a node. That is the boundary of what this fallback can check.
- **Helm installs the Ory chart.** The release is `deployed` with app version `v26.2.0`, its Deployment, two Services and the chart-generated Secret exist, and the pod is `Pending`. Helm does not wait for pods unless you pass `--wait`.

## Step 6: stop, start and free resources

A running k3d cluster keeps the Kubernetes control plane, Traefik and every lab pod running even when you are not using them. Switch it off between study sessions:

```bash
./cluster.sh stop      # k3d cluster stop iam-lab: stops the containers, keeps all state
./cluster.sh start     # k3d cluster start iam-lab: starts them again and waits for the API
./cluster.sh status    # k3d cluster list, plus the nodes if the API answers
./cluster.sh delete    # k3d cluster delete iam-lab: removes containers, network and volumes, and the kubeconfig file
```

`stop` and `delete` were captured above on the broken cluster: `stop` sent `SIGTERM` to the server container (`Exited (143)`), and `delete` removed the containers, the cluster network and the image volume. `start` waits for k3s to report ready, so it could not succeed on the author's machine. k3d v5.9.0 also has `k3d cluster restart` (new in this release, according to its release notes).

> [!tip] Free the disk too
> Stopping a cluster frees memory and CPU, not disk. Images stay in the container engine, and deleting a cluster does not remove them either: after the rolled-back attempts in step 4, `rancher/k3s:v1.35.10-k3s1`, `k3d-tools:5.9.0` and `k3d-proxy:5.9.0` were still listed by `docker image ls`. `docker image prune -a` removes images no container uses.

## Step 7: the rest of the toolbox

Most labs before Module 06's Kubernetes labs use plain binaries and Compose. `toolbox.sh` exercises each of those tools once. Compose file `compose.yml`:

```yaml
services:
  mailpit:
    image: docker.io/axllent/mailpit:v1.33.1
    ports:
      - "127.0.0.1:${SMTP_PORT:-23625}:1025"
      - "127.0.0.1:${WEB_PORT:-23626}:8025"
    environment:
      MP_MAX_MESSAGES: "500"
```

`toolbox.sh`:

```bash
#!/usr/bin/env bash
# Exercises the non-Kubernetes tools the labs use: Compose + Mailpit, the step CLI, a uv-managed Python
# environment with PyJWT, the Ory binaries and images, and headless Chrome with a throwaway profile.
set -u
cd "$(dirname "$0")"
export COMPOSE_PROJECT_NAME=${PROJECT:-lab00}
SMTP_PORT=${SMTP_PORT:-23625}; WEB_PORT=${WEB_PORT:-23626}; WWW_PORT=${WWW_PORT:-23610}
export SMTP_PORT WEB_PORT
BIN=${ORY_BIN:-../../bin}
rm -rf tmp.*
cleanup() { docker compose down -v >/dev/null 2>&1; [ -n "${WWW:-}" ] && kill "$WWW" 2>/dev/null; rm -rf tmp.*; }
trap cleanup EXIT

echo "== 1. Compose: Mailpit catches email on 127.0.0.1:$SMTP_PORT"
docker compose up -d --quiet-pull >/dev/null 2>&1 || { echo "compose up failed"; exit 1; }
for _ in $(seq 1 30); do curl -sf "http://127.0.0.1:$WEB_PORT/api/v1/info" >/dev/null && break; sleep 1; done
echo "  mailpit $(curl -s "http://127.0.0.1:$WEB_PORT/api/v1/info" | jq -r .Version)"
printf 'From: Auth <no-reply@auth.example.com>\r\nTo: Asha <asha@example.com>\r\nSubject: Your recovery code is 123456\r\n\r\nLab 00 test message.\r\n' > tmp.mail
curl -s --url "smtp://127.0.0.1:$SMTP_PORT" --mail-from no-reply@auth.example.com --mail-rcpt asha@example.com --upload-file tmp.mail
curl -s "http://127.0.0.1:$WEB_PORT/api/v1/messages" | jq -c '{total, first: (.messages[0] | {From: .From.Address, To: [.To[].Address], Subject})}' | sed 's/^/  /'

echo "== 2. step CLI (container smallstep/step-cli:0.31.0): an EC P-256 key and a signed JWT"
docker pull -q docker.io/smallstep/step-cli:0.31.0 >/dev/null 2>&1
docker run --rm docker.io/smallstep/step-cli:0.31.0 sh -c '
  cd /tmp && step version | head -1 >&2 &&
  step crypto jwk create pub.json priv.json --kty EC --crv P-256 --no-password --insecure >/dev/null 2>&1 &&
  jq -c . pub.json &&
  step crypto jwt sign --key priv.json --iss https://auth.example.com --aud https://api.example.com --sub asha --exp "$(( $(date +%s) + 300 ))"' \
  > tmp.step 2> tmp.step.err || { cat tmp.step.err; exit 1; }
sed 's/^/  /' tmp.step.err
head -1 tmp.step > tmp.jwk.json
tail -1 tmp.step > tmp.jwt
echo "  public JWK: $(jq -c '{kty, crv, alg, use, kid: (.kid[0:12] + "...")}' tmp.jwk.json)"
echo "  JWT: $(cut -c1-40 tmp.jwt)... ($(tr -cd . < tmp.jwt | wc -c) dots, $(wc -c < tmp.jwt) bytes)"

echo "== 3. Python 3.13 + uv: verify that JWT with PyJWT"
if python3 -c 'import ensurepip' 2>/dev/null; then echo "  python3 -m venv: available"; else echo "  python3 -m venv: unavailable (no ensurepip), using uv"; fi
uv venv -q --python python3 tmp.venv && uv pip install -q --python tmp.venv/bin/python pyjwt==2.15.1 cryptography==50.0.2 || exit 1
tmp.venv/bin/python -I - tmp.jwk.json tmp.jwt <<'EOF'
import json, sys, jwt
key = jwt.PyJWK(json.load(open(sys.argv[1])))
token = open(sys.argv[2]).read().strip()
claims = jwt.decode(token, key, algorithms=["ES256"], audience="https://api.example.com", issuer="https://auth.example.com")
print("  PyJWT", jwt.__version__, "header:", jwt.get_unverified_header(token))
print("  verified claims:", sorted(claims), "sub =", claims["sub"], "lifetime =", claims["exp"] - claims["iat"], "s")
try:
    jwt.decode(token, key, algorithms=["ES256"], audience="https://app.example.com", issuer="https://auth.example.com")
except jwt.InvalidAudienceError as e:
    print("  wrong audience rejected:", e)
EOF

echo "== 4. Ory v26.2.0"
for c in kratos hydra; do
  if [ -x "$BIN/$c" ]; then echo "  $c binary: $("$BIN/$c" version 2>&1 | grep -i '^version' | tr -s '\t ' ' ')"; else echo "  $c binary: missing, run demos/build-ory.sh"; fi
done
for c in kratos hydra keto oathkeeper; do
  echo "  oryd/$c:v26.2.0 image: $(docker run --rm docker.io/oryd/$c:v26.2.0 version 2>&1 | grep -i '^version' | tr -s '\t ' ' ')"
done
echo "  boxyhq/jackson:26.2.0 image: $(docker image inspect docker.io/boxyhq/jackson:26.2.0 >/dev/null 2>&1 || docker pull -q docker.io/boxyhq/jackson:26.2.0 >/dev/null; docker run --rm --entrypoint node docker.io/boxyhq/jackson:26.2.0 -p 'require("./package.json").name + " " + require("./package.json").version' 2>&1 | tail -1)"

echo "== 5. Headless Chrome with a throwaway profile and example.com hostnames mapped to 127.0.0.1"
mkdir -p tmp.www tmp.chrome
echo '<!doctype html><title>Lab 00 OK</title><p id="o"></p><script>o.textContent = location.origin + " cookieEnabled=" + navigator.cookieEnabled</script>' > tmp.www/index.html
python3 -m http.server -b 127.0.0.1 -d tmp.www "$WWW_PORT" >/dev/null 2>&1 & WWW=$!
sleep 1
echo "  $(google-chrome --version)"
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PWD/tmp.chrome" \
  --host-resolver-rules="MAP app.example.com 127.0.0.1" --virtual-time-budget=2000 --dump-dom \
  "http://app.example.com:$WWW_PORT/" 2>/dev/null | grep -o '<title>.*</title>\|<p id="o">[^<]*' | sed 's/^/  /'
```

Before running it, build the Ory binaries once (it clones Kratos, Hydra, Keto and Oathkeeper at `v26.2.0` into `demos/src/` and builds them with SQLite support into `demos/bin/`):

```bash
../../build-ory.sh
./toolbox.sh
```

Output (`PROJECT=u31-lab00`, rootless Podman, `ORY_BIN` pointing at binaries built from the v26.2.0 tags, captured 2026-11-29):

```text
== 1. Compose: Mailpit catches email on 127.0.0.1:23625
  mailpit v1.33.1
  {"total":1,"first":{"From":"no-reply@auth.example.com","To":["asha@example.com"],"Subject":"Your recovery code is 123456"}}
== 2. step CLI (container smallstep/step-cli:0.31.0): an EC P-256 key and a signed JWT
  Smallstep CLI/0.31.0 (linux/amd64)
  public JWK: {"kty":"EC","crv":"P-256","alg":"ES256","use":"sig","kid":"qT3dewh0-al_..."}
  JWT: eyJhbGciOiJFUzI1NiIsImtpZCI6InFUM2Rld2gw... (2 dots, 466 bytes)
== 3. Python 3.13 + uv: verify that JWT with PyJWT
  python3 -m venv: unavailable (no ensurepip), using uv
  PyJWT 2.15.1 header: {'alg': 'ES256', 'kid': 'qT3dewh0-al_sQerhXerbyVyS4uxYCk_bpWFF1Sa5uY', 'typ': 'JWT'}
  verified claims: ['aud', 'exp', 'iat', 'iss', 'jti', 'nbf', 'sub'] sub = asha lifetime = 300 s
  wrong audience rejected: Audience doesn't match
== 4. Ory v26.2.0
  kratos binary: Version: master
  hydra binary: Version: v26.2.0
  oryd/kratos:v26.2.0 image: Version: v26.2.0
  oryd/hydra:v26.2.0 image: Version: v26.2.0
  oryd/keto:v26.2.0 image: Version: v26.2.0
  oryd/oathkeeper:v26.2.0 image: Version: v26.2.0
  boxyhq/jackson:26.2.0 image: polis 26.2.0
== 5. Headless Chrome with a throwaway profile and example.com hostnames mapped to 127.0.0.1
  Google Chrome 148.0.7778.178 
  <title>Lab 00 OK</title>
  <p id="o">http://app.example.com:23610 cookieEnabled=true
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run was identical except for the key ID and the JWT, which come from a freshly generated key each time.

### Reading the output

1. **Compose and Mailpit.** Compose started Mailpit; one message sent with curl over SMTP appeared in Mailpit's REST API with the right sender, recipient and subject. Kratos's courier will send its verification and recovery emails the same way in [[Lab 07 - Kratos End to End]]. Open `http://127.0.0.1:23626` while it runs to see the web inbox.
2. **step.** `step crypto jwk create` made an EC P-256 key pair as JSON Web Keys (JWK, the JSON key format from RFC 7517), and `step crypto jwt sign` produced a compact JWT: three base64url parts separated by two dots. The tool runs in a container, so nothing is installed on your machine. To install the binary instead, download `step_linux_amd64.tar.gz` from the [v0.31.0 release](https://github.com/smallstep/cli/releases/tag/v0.31.0) and verify it against the release's `checksums.txt`.
3. **PyJWT.** The environment was created with `uv`, because `python3 -m venv` is unavailable here. PyJWT verified the signature with the public JWK, checked `aud`, `iss` and `exp`, and refused the same token when the expected audience was `https://app.example.com`. `step` adds `iat`, `nbf` and `jti` claims on its own. The decoding was done locally: never paste a real token into a website ([[02 - Inspecting and Validating Tokens Safely]]).
4. **Ory.** All four official images report `v26.2.0`. The Polis image is still published as `boxyhq/jackson`, but its `package.json` calls itself `polis` version `26.2.0`. The source-built Kratos says `master` for the reason explained in step 1.
5. **Chrome.** A headless Chrome with a brand-new profile in the lab folder loaded `http://app.example.com:23610/`, which resolved to `127.0.0.1` through `--host-resolver-rules`, ran the page's JavaScript, and reported cookies enabled. The browser labs that use the book's example host names use this pattern, and those served over HTTPS add `--ignore-certificate-errors-spki-list` to trust their own throwaway certificate by public key without installing anything.

## Expected browser behaviour

- `http://127.0.0.1:23626/` (while `docker compose up` runs) shows Mailpit's inbox with the test message from Auth to Asha.
- In a normal Chrome window, `chrome://version` shows the version and the profile path. For labs, start a separate instance with `--user-data-dir` pointing at an empty folder, so your real cookies and sign-ins are never involved.
- The headless smoke page in step 7 is the scripted version of opening `http://app.example.com:23610/` and seeing the title "Lab 00 OK".

## How to verify success

- [ ] `./check-tools.sh` shows every tool, and either the engine is rootful Docker or the delegated controllers include `cpuset`.
- [ ] `./install-k3d.sh` printed three identical hashes and `k3d version v5.9.0`.
- [ ] `./cluster.sh create` printed one `Ready` node, and `./cluster.sh smoke` printed the `whoami` headers.
- [ ] `./cluster.sh stop` and `./cluster.sh start` work, and `kubectl config current-context` (without `--kubeconfig`) still shows the context you had before the lab.
- [ ] `./api-check.sh` shows `readyz: ok` and a `deployed` Hydra release.
- [ ] `./toolbox.sh` shows the Mailpit message, a verified JWT, `v26.2.0` for the Hydra binary and all four Ory images (and for Kratos once rebuilt with the current `demos/build-ory.sh`), `polis 26.2.0`, and the Chrome page title.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| k3d waits about 3 minutes, then "error waiting for log line `k3s is up and running`" and rolls back | k3s exited during start-up. Most often on rootless engines: `failed to find cpuset cgroup (v2)` in the server log | Run `diagnose-k3d.sh` to see the real error. For `cpuset`: option A or B in step 2 |
| `Cannot connect to the Docker daemon at unix:///var/run/docker.sock` | Docker not running, or Podman in use without `DOCKER_HOST` | `sudo systemctl start docker`, or `systemctl --user start podman.socket` and export `DOCKER_HOST` |
| k3d works with Docker but not Podman, even with delegation | k3d reads `DOCKER_SOCK` as well as `DOCKER_HOST` | Export both (`cluster.sh` does it for you) |
| k3d nodes cannot resolve each other's names on Podman | Podman's default network has DNS disabled, according to k3d's Podman page | Let k3d create its own network (the default) or create one with `podman network create k3d` |
| `sha256sum: _dist/k3d-linux-amd64: No such file or directory`, or `no properly formatted checksum lines found` | k3d's `checksums.txt` lists `_dist/k3d-linux-amd64`, so `sha256sum -c` looks for that path, or a grep for the bare name matches nothing | Compare the hash value (`install-k3d.sh`) |
| `The virtual environment was not created successfully because ensurepip is not available` | Debian without `python3-venv` | `sudo apt install python3.13-venv`, or use `uv venv` |
| `Warning: version difference between client (1.37) and server (1.35)` | kubectl is two minor versions ahead of the cluster | Usually harmless for these labs; use kubectl 1.36 or a 1.36 k3s image if something misbehaves |
| `Error from server (NotFound): namespaces "lab00" not found` during `--dry-run=server` | The namespace in the same file is not created by a dry run | Create the namespace first, or use `--dry-run=client` for a schema-free check |
| `kratos version` prints `master` | Built from source without `-ldflags` (an older copy of `demos/build-ory.sh`, or a plain `go build`) | Harmless; check the tag with `git describe --tags`, or rebuild with the current `demos/build-ory.sh` |
| `bind: address already in use` | Another program uses a lab port | Pass a different port through the script's environment variable |
| A lab command changed something on your real cluster | It ran without `--kubeconfig` | Use the scripts as written; check `kubectl config current-context` before improvising |

## Cleanup

```bash
./cluster.sh delete                 # the k3d cluster, its network, volumes and the kubeconfig file
docker compose -p lab00 down -v     # Mailpit, if you started it by hand
docker ps -a                        # nothing from the lab should be left
```

`api-check.sh`, `diagnose-k3d.sh` and `toolbox.sh` clean up after themselves (containers, temporary kubeconfigs, the Python environment and the Chrome profile) even when they fail. To remove k3d itself: `rm ~/.local/bin/k3d`. To undo option B, delete `/etc/systemd/system/user@.service.d/delegate.conf`, run `sudo systemctl daemon-reload`, and log in again.

## Extension exercises

1. Start the cluster with the 1.36 image (`K3S_IMAGE=docker.io/rancher/k3s:v1.36.6-k3s1 ./cluster.sh create`) and confirm that the version-skew warning disappears.
2. Add a second guard to `cluster.sh`: refuse to run if the kubeconfig's `current-context` is not `k3d-$CLUSTER`. Test it by editing the file to point at another context.
3. Write `step` and PyJWT commands that produce and verify an RS256 token, then make PyJWT reject it by passing `algorithms=["ES256"]`. Explain why the `algorithms` list must never come from the token ([[13 - JWT Validation and Attacks]]).
4. Send a multipart email with an HTML part to Mailpit and fetch the HTML through `GET /api/v1/message/{ID}`.
5. Build Kratos with the release `-ldflags` from `.docker/Dockerfile-build` so that `kratos version` prints `v26.2.0`.

## Key takeaways

- Pin every tool and verify every download. A checksum in your script protects you; a checksum only on the download server protects against corruption, not replacement.
- Every Kubernetes command in a lab names its own kubeconfig and refuses anything that is not `127.0.0.1` on the lab port. k3d gets `--kubeconfig-update-default=false --kubeconfig-switch-context=false`.
- k3d is only as capable as the container engine under it. Rootless engines need `cpuset` (and `cpu`, `io`) delegated by systemd before k3s can start.
- When k3d gives up waiting, the reason is in the k3s server log. Container status `Up` and `1/1` servers do not mean Kubernetes is healthy.
- Without a node you can still validate manifests and charts against a real API server: server-side dry runs, applies and Helm installs all work, and only pods stay `Pending`.
- `k3d cluster stop` frees CPU and memory and keeps state; `delete` removes everything.
- The supporting tools are small and local: Mailpit for email, `step` and PyJWT for tokens, `uv` for Python environments, headless Chrome with a throwaway profile and host-resolver rules for browser behaviour.

## Common misconceptions

- **"k3d runs Kubernetes, so if Docker runs containers, k3d will work."** Rootless engines run ordinary containers fine and still cannot run a kubelet without the right cgroup controllers.
- **"`k3d cluster list` shows 1/1 servers, so the cluster is up."** It counts running containers. The captured diagnosis shows `1/1` while k3s had already exited.
- **"`--dry-run=client` validated my manifest."** It checks only what the client knows. A server-side dry run checks the real API schema, admission and namespaces.
- **"Being in the `docker` group is a convenience setting."** Docker's documentation says it grants root-level privileges.
- **"A source build that says `master` is the wrong version."** For Kratos it only means the version variable was not set at link time; check the git tag.
- **"Pasting a token into an online decoder is fine for a test token."** Build the habit with test tokens so you never do it with real ones. Decode locally.

## Self-check questions

1. Which two k3d flags keep `k3d cluster create` from changing your default kubeconfig, and which flag of `k3d kubeconfig write` must you always pass?
2. On a rootless Podman machine, `k3d cluster create` times out waiting for `k3s is up and running`. Where do you look for the cause, and what was the cause in this lab?
3. Why did `grep k3d-linux-amd64 checksums.txt | sha256sum -c -` fail, and why is the pinned hash in the script more valuable than `checksums.txt`?
4. What can `api-check.sh` prove about a manifest, and what can it not prove?
5. What does `k3d cluster stop` free, and what does it keep?
6. The tool check shows `kratos Version: master`. Is the binary built from the wrong code?

> [!success]- Answers
> 1. `--kubeconfig-update-default=false` and `--kubeconfig-switch-context=false` on `create`; `--output <file>` on `k3d kubeconfig write`, because its help says the default output comes from `$KUBECONFIG` or `~/.kube/config`.
> 2. In the server container's log, keeping the containers with `--no-rollback` (`diagnose-k3d.sh`). The cause was `level=fatal msg="Error: failed to find cpuset cgroup (v2)"`: the user session had only `cpu memory pids` delegated.
> 3. The file names entries `_dist/k3d-linux-amd64`, so `sha256sum -c` looks for a file at that path. A checksum published next to the binary would be replaced together with the binary by anyone who can replace the binary; the hash pinned in your script was recorded once and does not change.
> 4. It proves that the objects pass the API server's validation and admission, that they can be created, and that Helm can install and track the chart. It cannot prove that the pods start, that images pull, that probes pass, or that traffic flows through the ingress, because there is no node.
> 5. It stops the node and load balancer containers, freeing CPU and memory. It keeps the containers, volumes, cluster state and the kubeconfig, so `start` brings everything back.
> 6. No. The binary was built from the `v26.2.0` tag; Kratos's `Version` variable defaults to `master` and only release builds set it with `-ldflags`. `git describe --tags` in the source folder confirms the tag.

## Exercises

1. Run `check-tools.sh` on your machine and write down every difference from the captured output. For each, decide whether it matters for the labs.
2. Fix cgroup delegation (option B) on a machine where it is missing, then run `diagnose-k3d.sh` again and compare its output with the captured one.
3. Change `cluster.sh` so that `create` also writes the cluster's CA certificate fingerprint to the terminal, and verify it with `openssl` against the API server's certificate on port 23600.
4. Time `./cluster.sh stop` and `./cluster.sh start` on your machine and note how much memory `docker stats --no-stream` shows before and after.

## What changed in your mental model?

Before: a lab environment is a list of things to install, and local Kubernetes is a single command. After: an environment is a set of pinned, verified versions plus guard rails that keep lab commands away from real systems. Local Kubernetes is a stack (container engine, cgroups, k3s, k3d's proxy), and when it fails you read the lowest layer's log, not the top layer's timeout. Even a machine that cannot run pods can validate everything above the pod.

## Can you explain this to a teammate?

A teammate's `k3d cluster create` fails after three minutes on a fresh Fedora laptop with rootless Podman. In two minutes, explain what k3d was waiting for, how to find the real error, what `failed to find cpuset cgroup (v2)` means, and the two ways to fix it, including the security trade-off of the `docker` group.

## Red-team this design

> A team's onboarding script for its identity lab runs `curl -s https://raw.githubusercontent.com/k3d-io/k3d/main/install.sh | bash`, then `k3d cluster create` with defaults, then `kubectl apply -f manifests/` and `helm install kratos ory/kratos` without flags. It publishes the API server and the ingress on `0.0.0.0`. To save time it adds every developer to the `docker` group on a shared build server and runs the labs there. Test tokens are checked by pasting them into a popular online JWT decoder.

What can go wrong?

> [!success]- Discussion
> - **Unpinned installer:** whatever the `main` branch serves at that moment runs as the developer, unreviewed. Pin a version and verify a checksum you recorded.
> - **Default kubeconfig handling:** `k3d cluster create` with defaults updates `~/.kube/config` and switches the current context. The following `kubectl apply` and `helm install` go to whichever context is current, which on a developer laptop may be a production cluster if anything went wrong. Pass `--kubeconfig` everywhere and guard on the server address.
> - **`0.0.0.0` bindings:** the lab API server and any lab app with known test credentials are reachable from the network. Bind to `127.0.0.1`.
> - **Shared `docker` group:** every member gets root-equivalent access to the shared server and can read the others' containers, volumes and secrets.
> - **Online decoder:** it builds the habit of pasting tokens into third-party sites, and one day it will be a real token. Decode locally with PyJWT, `step` or `jq`.
> - **Unpinned chart:** `helm install ory/kratos` takes the latest chart and app version, so the lab drifts from the book and from production. Pin chart 0.65.0 and verify its checksum.

## Common interview and system-design question

*"How would you set up a reproducible local Kubernetes environment for a team learning a security-sensitive stack?"* A strong answer pins every tool and image by version (and by checksum or digest where possible), chooses a light distribution that can be stopped (k3d or kind), keeps lab credentials in a lab-local kubeconfig and never in the default one, binds everything to loopback, scripts creation and teardown, documents the engine requirements (rootful versus rootless, cgroup delegation) with a diagnosis path, and gives a fallback for machines that cannot run pods (API-only validation, server-side dry runs). Strong candidates mention that container status does not equal cluster health, explain the `docker` group's privilege, and keep test tokens out of online tools.

## What to build next

Do [[Lab 01 - Sessions and Cookies from Scratch]], which needs only Go, curl, openssl and Chrome from this lab. Keep the cluster stopped until the Kubernetes labs ([[Lab 07 - Kratos End to End]] onwards) and [[09 - Running Ory on Kubernetes]].

**Next:** [[Lab 01 - Sessions and Cookies from Scratch]]
