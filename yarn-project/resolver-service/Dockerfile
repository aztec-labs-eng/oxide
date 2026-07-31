# Build context = repo root.
#
# PREREQUISITE: build from a bootstrapped tree.
#
# Base Debian trixie, for native bb backend.

# ---------- Stage 1: builder ----------
FROM node:24-trixie-slim@sha256:366fdef91728b1b7fa18c84fba63b6e79ed77b7e10cc206878e9705da4d7b169 AS builder
WORKDIR /repo

ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# python3 / make / g++ / git: @aztec deps build native bindings during install
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-setuptools make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare yarn@4.5.2 --activate

# Yarn workspace skeleton — every workspace's package.json must be visible so
# `yarn install --immutable` resolves the same graph the lockfile was built from.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
COPY yarn-project/account-service/package.json /repo/yarn-project/account-service/package.json
COPY yarn-project/atlatl-js/package.json /repo/yarn-project/atlatl-js/package.json
COPY yarn-project/atlatl-oxide/package.json /repo/yarn-project/atlatl-oxide/package.json
COPY yarn-project/deploy-lib/package.json /repo/yarn-project/deploy-lib/package.json
COPY yarn-project/end-to-end/package.json /repo/yarn-project/end-to-end/package.json
COPY yarn-project/noir-contracts.js/package.json /repo/yarn-project/noir-contracts.js/package.json
COPY yarn-project/oxide-client/package.json /repo/yarn-project/oxide-client/package.json
COPY yarn-project/oxide-relayer/package.json /repo/yarn-project/oxide-relayer/package.json
COPY yarn-project/refund-proof/package.json /repo/yarn-project/refund-proof/package.json
COPY yarn-project/resolver-lib/package.json /repo/yarn-project/resolver-lib/package.json
COPY yarn-project/resolver-proof/package.json /repo/yarn-project/resolver-proof/package.json
COPY yarn-project/resolver-service/package.json /repo/yarn-project/resolver-service/package.json
COPY yarn-project/scripts/package.json /repo/yarn-project/scripts/package.json
COPY yarn-project/tee-enclave/package.json /repo/yarn-project/tee-enclave/package.json
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json
COPY yarn-project/tee-registrar/package.json /repo/yarn-project/tee-registrar/package.json
COPY yarn-project/tee-router/package.json /repo/yarn-project/tee-router/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json

# Full source for the build graph only.
COPY yarn-project/oxide-lib /repo/yarn-project/oxide-lib
COPY yarn-project/l1-contracts /repo/yarn-project/l1-contracts
COPY yarn-project/refund-proof /repo/yarn-project/refund-proof
COPY yarn-project/oxide-client /repo/yarn-project/oxide-client
COPY yarn-project/resolver-lib /repo/yarn-project/resolver-lib
COPY yarn-project/resolver-proof /repo/yarn-project/resolver-proof
COPY yarn-project/noir-contracts.js /repo/yarn-project/noir-contracts.js
COPY yarn-project/watcher-lib /repo/yarn-project/watcher-lib
COPY yarn-project/resolver-service /repo/yarn-project/resolver-service
COPY noir-projects /repo/noir-projects

# The pinned SponsoredFPC artifact (the canonical class oxide publishes at a fixed salt). Single
# canonical copy lives in deploy-lib/; the service reads it via the env var below.
COPY yarn-project/deploy-lib/artifacts/sponsored_fpc_5.1.0.json /repo/yarn-project/deploy-lib/artifacts/sponsored_fpc_5.1.0.json

# Install, then build the dependency chain. noir-contracts.js codegen (`yarn generate` → aztec:builder
# → bb) needs a full CRS and is a host/bootstrap concern, so we don't regenerate it here: its prebuilt
# `src/` + `artifacts/` are copied in (only `dest/` is .dockerignored), and we just `tsc`-compile them.
RUN cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/oxide-lib build && \
    yarn workspace @oxide/l1-contracts build && \
    yarn workspace @oxide/refund-proof build && \
    (cd noir-contracts.js && ../node_modules/.bin/tsc -p tsconfig.json) && \
    yarn workspace @oxide/oxide-client build && \
    yarn workspace @oxide/resolver-lib build && \
    yarn workspace @oxide/resolver-proof build && \
    yarn workspace @oxide/watcher-lib build && \
    yarn workspace @oxide/resolver-service build && \
    yarn workspaces focus @oxide/resolver-service --production

# ---------- Stage 2: runtime ----------
FROM node:24-trixie-slim@sha256:366fdef91728b1b7fa18c84fba63b6e79ed77b7e10cc206878e9705da4d7b169 AS runtime
WORKDIR /repo/yarn-project

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    NODE_ENV=production \
    OXIDE_RESOLVER_SPONSORED_FPC_ARTIFACT_PATH=/repo/yarn-project/deploy-lib/artifacts/sponsored_fpc_5.1.0.json

# Copy the built, pruned workspace.
COPY --from=builder /repo/yarn-project /repo/yarn-project

# resolver-proof loads the pinned circuit JSON at runtime from /repo/noir-projects/...
COPY --from=builder /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json

CMD ["node", "resolver-service/dest/main.js"]
