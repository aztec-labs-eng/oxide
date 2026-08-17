# Build context = repo root. The repo's .dockerignore keeps node_modules out
# so the workspace skeleton below is the only large copy.
#
# Multi-stage: stage 1 compiles TS via the workspace's yarn install (matches
# the lockfile pin), stage 2 ships just the compiled JS on a slim Node base.
# The proxy has zero runtime npm deps (Node stdlib `http` + `net` + a local
# framing module), so the runtime stage has no node_modules at all.

# ---------- Stage 1: builder ----------
# Same base digest as enclave/Dockerfile — any rotation should move both in
# lockstep so reproducibility checks compare apples to apples.
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS builder
WORKDIR /repo

ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# python3 / make / g++ / git: transitive @aztec deps (bcrypto, lmdb, leveldown,
# msgpackr-extract, @swc/core) build native bindings during `yarn install`,
# even though @oxide/tee-proxy itself has no runtime deps. Without these, the
# install fails with cryptic "couldn't be built successfully" errors.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare yarn@4.5.2 --activate

# Yarn workspace skeleton — every workspace's package.json must be visible so
# `yarn install --immutable` agrees with the lockfile. Only tee-proxy's source
# is copied in full; the other workspaces contribute their package.json so
# yarn resolves a consistent workspace graph.
# yarn itself comes from corepack (above); the repo commits no .yarn/ releases,
# plugins, or file patches, so there is nothing under .yarn/ to copy.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
COPY yarn-project/account-service/package.json /repo/yarn-project/account-service/package.json
COPY yarn-project/atlatl-js/package.json /repo/yarn-project/atlatl-js/package.json
COPY yarn-project/atlatl-oxide/package.json /repo/yarn-project/atlatl-oxide/package.json
COPY yarn-project/deploy-lib/package.json /repo/yarn-project/deploy-lib/package.json
COPY yarn-project/end-to-end/package.json /repo/yarn-project/end-to-end/package.json
COPY yarn-project/l1-contracts/package.json /repo/yarn-project/l1-contracts/package.json
COPY yarn-project/noir-contracts.js/package.json /repo/yarn-project/noir-contracts.js/package.json
COPY yarn-project/oxide-client/package.json /repo/yarn-project/oxide-client/package.json
COPY yarn-project/oxide-lib/package.json /repo/yarn-project/oxide-lib/package.json
COPY yarn-project/oxide-relayer/package.json /repo/yarn-project/oxide-relayer/package.json
COPY yarn-project/telemetry/package.json /repo/yarn-project/telemetry/package.json
COPY yarn-project/refund-proof/package.json /repo/yarn-project/refund-proof/package.json
COPY yarn-project/resolver-lib/package.json /repo/yarn-project/resolver-lib/package.json
COPY yarn-project/resolver-proof/package.json /repo/yarn-project/resolver-proof/package.json
COPY yarn-project/resolver-service/package.json /repo/yarn-project/resolver-service/package.json
COPY yarn-project/scripts/package.json /repo/yarn-project/scripts/package.json
COPY yarn-project/snapshot-service/package.json /repo/yarn-project/snapshot-service/package.json
COPY yarn-project/tee-enclave/package.json /repo/yarn-project/tee-enclave/package.json
COPY yarn-project/tee-registrar/package.json /repo/yarn-project/tee-registrar/package.json
COPY yarn-project/tee-router/package.json /repo/yarn-project/tee-router/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json
COPY yarn-project/tee-proxy /repo/yarn-project/tee-proxy

# `.yarnrc.yml` reads ${GITHUB_PACKAGES_TOKEN} for the @aztec-labs-eng scope on GitHub Packages, and
# yarn errors on an unset variable rather than falling through to an anonymous 401. A BuildKit secret
# rather than an ARG: an ARG lands in `docker history` and this is a credential.
RUN --mount=type=secret,id=github_packages_token \
    export GITHUB_PACKAGES_TOKEN="$(cat /run/secrets/github_packages_token)" && \
    cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/tee-proxy build

# ---------- Stage 2: runtime ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS runtime
WORKDIR /app

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# Proxy has zero runtime npm deps; no node_modules COPY.
COPY --from=builder /repo/yarn-project/tee-proxy/package.json /app/package.json
COPY --from=builder /repo/yarn-project/tee-proxy/dest /app/dest

# Runtime config is env-driven (OXIDE_PROXY_HTTP_PORT, OXIDE_PROXY_TCP_HOST,
# OXIDE_PROXY_TCP_PORT, OXIDE_PROXY_TIMEOUT_MS). Defaults are 8080 / 127.0.0.1
# / 5001 / 60000 — see src/proxy.ts.
EXPOSE 8080

CMD ["node", "/app/dest/proxy.js"]
