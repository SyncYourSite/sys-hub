# SyS Hub in a container: the hub (default target) and the demo (target "demo"), built from the same layers.
#
#   docker build -t sys-hub:local .                 # the hub
#   docker build -t sys-hub:demo --target demo .    # the demo: fake agents, no account, no network
#
# Normally used through compose.yaml (the hub) and compose.demo.yaml (the demo). Guide: docs/deploy.md (English),
# docs/deploy.fr.md (français).
#
# Base image: Node.js 26 "Lithium", the active LTS line, on Debian 12 (bookworm) slim. CI runs the test suite on
# Node 22.18 (the minimum in package.json), 22, 24 and 26. The base is pinned by digest, so a build always starts from the
# same bytes. To move to a newer Node 26 or Debian patch release, run
#   docker buildx imagetools inspect node:26-bookworm-slim
# and copy its "Digest:" value here.
ARG NODE_IMAGE=node:26-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e

# ── runtime dependencies only (yaml), exactly as locked; no install scripts ──
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ── the application files: owned by root, readable by everyone, writable by no one else ──
FROM ${NODE_IMAGE} AS app
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json LICENSE ./
COPY src ./src
COPY web ./web
COPY node ./node
COPY examples ./examples
RUN chmod -R u=rwX,go=rX /app

# ── what the hub needs at run time ──
FROM ${NODE_IMAGE} AS runtime
# The hub runs these programs itself: ssh, ssh-keygen and ssh-keyscan (machines, setup wizard), git (the Brains), tar
# (scripts sent to a new machine, already in the base), bash and jq (node scripts in local mode), CA certificates (git
# over https) and tini (PID 1: forwards signals, reaps the ssh ControlMaster processes). No browser: playwright-core is
# a dev dependency, and the demo falls back to drawn screenshots without it.
# "apt-get upgrade": the pinned base keeps the Debian packages of its release day, so the security updates published
# since then (libc, zlib, PAM, util-linux…) are installed here. Docker caches this step: "docker compose build --no-cache"
# gets the newest ones (docs/deploy.md, section 6).
RUN export DEBIAN_FRONTEND=noninteractive \
 && apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends ca-certificates git jq openssh-client tini \
 && rm -rf /var/lib/apt/lists/*
# Runtime user: the image's "node" user, uid 1000 and gid 1000 (the build stops if that ever changes). 1000 is also the
# first user on most Linux hosts, which lets a forwarded ssh-agent socket and bind mounts work without changes.
# State lives in volumes, never in the image: /data (SQLite, keys, known_hosts, uploads…), /brains, /home/node, and
# /obsidian-config (shared with the Obsidian service of compose.yaml).
RUN test "$(id -u node):$(id -g node)" = "1000:1000" \
 && install -d -o node -g node -m 0700 /data /brains /home/node/.ssh \
 && install -d -o node -g node -m 0755 /obsidian-config \
 && chmod 0700 /home/node \
 && printf '#!/bin/sh\nexec node --disable-warning=ExperimentalWarning /app/src/cli.ts "$@"\n' > /usr/local/bin/hubctl \
 && chmod 0755 /usr/local/bin/hubctl
COPY --from=app /app /app
WORKDIR /app
# HUB_URL: where "hubctl run|status|tail|setup" find the hub when run inside the container (docker compose exec hub hubctl status).
ENV NODE_ENV=production \
    HUB_HOST=0.0.0.0 \
    HUB_PORT=8790 \
    HUB_URL=http://127.0.0.1:8790 \
    HUB_DATA=/data \
    HUB_BRAINS=/brains \
    HUB_TRANSPORT=ssh
# GET /healthz: no token, says only whether the hub and its database answer.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.HUB_PORT||8790)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
USER node
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "hubctl"]
CMD ["serve"]
LABEL org.opencontainers.image.title="SyS Hub" \
      org.opencontainers.image.description="Self-hosted control room for Claude Code agents: workflows across your machines over SSH, humans in the loop, no stored credentials." \
      org.opencontainers.image.source="https://github.com/SyncYourSite/sys-hub" \
      org.opencontainers.image.url="https://github.com/SyncYourSite/sys-hub#readme" \
      org.opencontainers.image.documentation="https://github.com/SyncYourSite/sys-hub/blob/main/docs/deploy.md" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

# ── the demo: fake agents (test/stub), local transport, nothing leaves the container ──
FROM runtime AS demo
USER root
# curl and procps: the fake Docker VM serves the review app through the same scripts as a real machine (http-relay.sh, pkill).
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl procps \
 && rm -rf /var/lib/apt/lists/*
# The demo marks the stubs executable each time it starts, so they belong to the runtime user.
COPY --chown=node:node test/stub ./test/stub
USER node
ENV HUB_PORT=8799 \
    HUB_URL=http://127.0.0.1:8799
EXPOSE 8799
# Listening off 127.0.0.1 needs HUB_TOKEN, or --insecure-no-token when the port is published on the host's 127.0.0.1 only
# (that is what compose.demo.yaml does).
CMD ["demo", "--host", "0.0.0.0", "--port", "8799"]

# ── the hub: last stage, so a plain "docker build ." gives the hub ──
FROM runtime AS hub
EXPOSE 8790
