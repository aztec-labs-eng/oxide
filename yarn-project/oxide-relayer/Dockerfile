# Build context = repo root.
#
# PREREQUISITE: run deployer/bash/relayer/prepare-relayer-image.sh (the refund circuit targets are
# compile-time JSON imports of @oxide/refund-proof).
#
# Public operator image: `docker run <image> run --bridge-receipt ... --read-l1-rpc ...` (see
# yarn-project/oxide-relayer/README.md). Relayer state defaults to /data/oxide-relayer-{portal}.sqlite3;
# operators mount /data to persist it.

# ---------- Stage 1: builder ----------
# Debian trixie base (same digest as resolver-service/Dockerfile): @aztec-foundation/bb.js's native module needs
# a newer libstdc++ than bookworm ships.
FROM node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS builder
WORKDIR /repo

ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# python3 / make / g++ / git: @aztec deps and sqlite3 build native bindings during install.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-setuptools make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare yarn@4.5.2 --activate

# Yarn workspace skeleton — every workspace's package.json must be visible so
# `yarn install --immutable` resolves the same graph the lockfile was built from.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
COPY yarn-project/account-service/package.json /repo/yarn-project/account-service/package.json
COPY yarn-project/deploy-lib/package.json /repo/yarn-project/deploy-lib/package.json
COPY yarn-project/end-to-end/package.json /repo/yarn-project/end-to-end/package.json
COPY yarn-project/migration-lib/package.json /repo/yarn-project/migration-lib/package.json
COPY yarn-project/experiments/package.json /repo/yarn-project/experiments/package.json
COPY yarn-project/scripts/package.json /repo/yarn-project/scripts/package.json
COPY yarn-project/l1-contracts/package.json /repo/yarn-project/l1-contracts/package.json
COPY yarn-project/l1-observer/package.json /repo/yarn-project/l1-observer/package.json
COPY yarn-project/noir-contracts.js/package.json /repo/yarn-project/noir-contracts.js/package.json
COPY yarn-project/oxide-client/package.json /repo/yarn-project/oxide-client/package.json
COPY yarn-project/oxide-lib-tee/package.json /repo/yarn-project/oxide-lib-tee/package.json
COPY yarn-project/oxide-lib/package.json /repo/yarn-project/oxide-lib/package.json
COPY yarn-project/oxide-relayer/package.json /repo/yarn-project/oxide-relayer/package.json
COPY yarn-project/probes/package.json /repo/yarn-project/probes/package.json
COPY yarn-project/refund-proof/package.json /repo/yarn-project/refund-proof/package.json
COPY yarn-project/resolver-lib/package.json /repo/yarn-project/resolver-lib/package.json
COPY yarn-project/resolver-proof/package.json /repo/yarn-project/resolver-proof/package.json
COPY yarn-project/resolver-service/package.json /repo/yarn-project/resolver-service/package.json
COPY yarn-project/snapshot-service/package.json /repo/yarn-project/snapshot-service/package.json
COPY yarn-project/tee-enclave/package.json /repo/yarn-project/tee-enclave/package.json
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json
COPY yarn-project/tee-registrar/package.json /repo/yarn-project/tee-registrar/package.json
COPY yarn-project/tee-router/package.json /repo/yarn-project/tee-router/package.json
COPY yarn-project/telemetry/package.json /repo/yarn-project/telemetry/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json

# Full source for the relayer's build graph only.
COPY yarn-project/telemetry /repo/yarn-project/telemetry
COPY yarn-project/oxide-lib-tee /repo/yarn-project/oxide-lib-tee
COPY yarn-project/oxide-lib /repo/yarn-project/oxide-lib
COPY yarn-project/l1-contracts /repo/yarn-project/l1-contracts
COPY yarn-project/refund-proof /repo/yarn-project/refund-proof
COPY yarn-project/noir-contracts.js /repo/yarn-project/noir-contracts.js
COPY yarn-project/oxide-client /repo/yarn-project/oxide-client
COPY yarn-project/watcher-lib /repo/yarn-project/watcher-lib
COPY yarn-project/oxide-relayer /repo/yarn-project/oxide-relayer

# refund-proof imports these compiled circuit JSONs at build time.
COPY noir-projects/frozen_notes_refund/target/frozen_notes_refund.json /repo/noir-projects/frozen_notes_refund/target/frozen_notes_refund.json
COPY noir-projects/frozen_deposits_refund/target/frozen_deposits_refund.json /repo/noir-projects/frozen_deposits_refund/target/frozen_deposits_refund.json
COPY noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json /repo/noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json

# Install, then build the dependency chain. noir-contracts.js codegen is a host/bootstrap concern:
# its prebuilt `src/` + `artifacts/` are copied in (only `dest/` is .dockerignored), so we just
# tsc-compile them here.
RUN cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/telemetry build && \
    yarn workspace @oxide/oxide-lib-tee build && \
    yarn workspace @oxide/oxide-lib build && \
    yarn workspace @oxide/l1-contracts build:release && \
    yarn workspace @oxide/refund-proof build && \
    (cd noir-contracts.js && ../node_modules/.bin/tsc -p tsconfig.json) && \
    yarn workspace @oxide/oxide-client build && \
    yarn workspace @oxide/watcher-lib build && \
    yarn workspace @oxide/oxide-relayer build && \
    yarn workspaces focus @oxide/oxide-relayer --production

# ---------- Stage 2: runtime ----------
FROM node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS runtime
WORKDIR /repo/yarn-project

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    NODE_ENV=production

# Copy the built, pruned workspace.
COPY --from=builder /repo/yarn-project /repo/yarn-project

# SQLite state and (typically) the operator's keystore live here.
RUN mkdir /data
VOLUME /data

# Formal release builds set these. Environment deployment builds intentionally keep the stable defaults so
# commit provenance does not change otherwise identical runtime bytes; their ECR tags and receipts record it.
ARG OXIDE_RELAYER_VERSION=dev
ARG GIT_SHA=unknown
ENV OXIDE_RELAYER_VERSION=${OXIDE_RELAYER_VERSION}
LABEL org.opencontainers.image.title="oxide-relayer" \
      org.opencontainers.image.version="${OXIDE_RELAYER_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}"

ENTRYPOINT ["node", "oxide-relayer/dest/bin/oxide-relayer.js"]
