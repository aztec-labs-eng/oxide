# Build context = repo root. The repo's .dockerignore keeps node_modules out
# so the workspace skeleton below is the only large copy.
#
# Multi-stage: stage 1 compiles TS via the workspace's yarn install (matches
# the lockfile pin), stage 2 ships the whole pruned workspace tree — not just
# node_modules — because `yarn workspaces focus` links the @oxide/telemetry
# workspace dependency by relative path.

# ---------- Stage 1: builder ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS builder
WORKDIR /repo

# python3 / make / g++ / git: transitive @aztec deps build native bindings during `yarn install`,
# even though @oxide/tee-router's own deps are pure JS.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare yarn@4.5.2 --activate

# Yarn workspace skeleton — every workspace's package.json must be visible so
# `yarn install --immutable` agrees with the lockfile.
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
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json
COPY yarn-project/tee-registrar/package.json /repo/yarn-project/tee-registrar/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json

# Full source for the build graph only.
COPY yarn-project/telemetry /repo/yarn-project/telemetry
COPY yarn-project/tee-router /repo/yarn-project/tee-router

# `.yarnrc.yml` reads ${GITHUB_PACKAGES_TOKEN} for the @aztec-labs-eng scope on GitHub Packages, and
# yarn errors on an unset variable rather than falling through to an anonymous 401. A BuildKit secret
# rather than an ARG: an ARG lands in `docker history` and this is a credential.
RUN --mount=type=secret,id=github_packages_token \
    export GITHUB_PACKAGES_TOKEN="$(cat /run/secrets/github_packages_token)" && \
    cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/telemetry build && \
    yarn workspace @oxide/tee-router build && \
    yarn workspaces focus @oxide/tee-router --production

# ---------- Stage 2: runtime ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS runtime
WORKDIR /repo/yarn-project

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# Copy the built, pruned workspace.
COPY --from=builder /repo/yarn-project /repo/yarn-project

# Runtime config is env-driven. Required: OXIDE_ROUTER_CLOUDMAP_NAMESPACE / _SERVICE, _IP_BUDGET_TABLE,
# _IP_BUDGET_MB_PARAM, AWS_REGION. Defaulted: OXIDE_ROUTER_HTTP_PORT, _DISCOVERY_INTERVAL_MS, _TIMEOUT_MS,
# _CONNECT_TIMEOUT_MS, _IP_BUDGET_WINDOW_MS. Telemetry (no-op when unset): OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
# OTEL_RESOURCE_ATTRIBUTES=service.version=<v>.
EXPOSE 8080

CMD ["node", "tee-router/dest/main.js"]
