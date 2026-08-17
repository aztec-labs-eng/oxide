# Build context = repo root.
#
# PREREQUISITE: build from a bootstrapped tree (noir-projects refund circuit targets must exist;
# they are compile-time JSON imports of @oxide/refund-proof).
#
# Public operator image: `docker run <image> run --env-manifest ... --read-l1-rpc ...` (see
# yarn-project/oxide-relayer/README.md). Relayer state defaults to /data/oxide-relayer.sqlite3;
# operators mount /data to persist it.

# ---------- Stage 1: builder ----------
# Debian trixie base (same digest as resolver-service/Dockerfile): @aztec/bb.js's native module needs
# a newer libstdc++ than bookworm ships.
FROM node:24-trixie-slim@sha256:366fdef91728b1b7fa18c84fba63b6e79ed77b7e10cc206878e9705da4d7b169 AS builder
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
COPY yarn-project/telemetry/package.json /repo/yarn-project/telemetry/package.json
COPY yarn-project/resolver-lib/package.json /repo/yarn-project/resolver-lib/package.json
COPY yarn-project/resolver-proof/package.json /repo/yarn-project/resolver-proof/package.json
COPY yarn-project/resolver-service/package.json /repo/yarn-project/resolver-service/package.json
COPY yarn-project/scripts/package.json /repo/yarn-project/scripts/package.json
COPY yarn-project/snapshot-service/package.json /repo/yarn-project/snapshot-service/package.json
COPY yarn-project/tee-enclave/package.json /repo/yarn-project/tee-enclave/package.json
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json
COPY yarn-project/tee-registrar/package.json /repo/yarn-project/tee-registrar/package.json
COPY yarn-project/tee-router/package.json /repo/yarn-project/tee-router/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json

# Full source for the relayer's build graph only.
COPY yarn-project/telemetry /repo/yarn-project/telemetry
COPY yarn-project/oxide-lib /repo/yarn-project/oxide-lib
COPY yarn-project/l1-contracts /repo/yarn-project/l1-contracts
COPY yarn-project/refund-proof /repo/yarn-project/refund-proof
COPY yarn-project/noir-contracts.js /repo/yarn-project/noir-contracts.js
COPY yarn-project/oxide-client /repo/yarn-project/oxide-client
COPY yarn-project/atlatl-js /repo/yarn-project/atlatl-js
COPY yarn-project/atlatl-oxide /repo/yarn-project/atlatl-oxide
COPY yarn-project/watcher-lib /repo/yarn-project/watcher-lib
COPY yarn-project/oxide-relayer /repo/yarn-project/oxide-relayer

# refund-proof imports these compiled circuit JSONs at build time.
COPY noir-projects/frozen_notes_refund/target/frozen_notes_refund.json /repo/noir-projects/frozen_notes_refund/target/frozen_notes_refund.json
COPY noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json /repo/noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json
COPY noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json /repo/noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json

# Install, then build the dependency chain. noir-contracts.js codegen is a host/bootstrap concern:
# its prebuilt `src/` + `artifacts/` are copied in (only `dest/` is .dockerignored), so we just
# tsc-compile them here.
# `.yarnrc.yml` reads ${GITHUB_PACKAGES_TOKEN} for the @aztec-labs-eng scope on GitHub Packages, and
# yarn errors on an unset variable rather than falling through to an anonymous 401. A BuildKit secret
# rather than an ARG: an ARG lands in `docker history` and this is a credential.
RUN --mount=type=secret,id=github_packages_token \
    export GITHUB_PACKAGES_TOKEN="$(cat /run/secrets/github_packages_token)" && \
    cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/telemetry build && \
    yarn workspace @oxide/oxide-lib build && \
    yarn workspace @oxide/l1-contracts build && \
    yarn workspace @oxide/refund-proof build && \
    (cd noir-contracts.js && ../node_modules/.bin/tsc -p tsconfig.json) && \
    yarn workspace @oxide/oxide-client build && \
    yarn workspace @atlatl/atlatl-js build && \
    yarn workspace @oxide/atlatl-oxide build && \
    yarn workspace @oxide/watcher-lib build && \
    yarn workspace @oxide/oxide-relayer build && \
    yarn workspaces focus @oxide/oxide-relayer --production

# ---------- Stage 2: runtime ----------
FROM node:24-trixie-slim@sha256:366fdef91728b1b7fa18c84fba63b6e79ed77b7e10cc206878e9705da4d7b169 AS runtime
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

ENTRYPOINT ["node", "oxide-relayer/dest/bin/oxide-relayer.js"]
