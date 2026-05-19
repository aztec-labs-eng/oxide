# Build context = repo root.
#
# Build prerequisite (cd-dev runs this in a workflow step before `docker
# build`; local builds must do the same):
#
#   cd l1-contracts && forge build
#
# The build context MUST include `l1-contracts/out/**` because
# yarn-project/l1-contracts/scripts/gen_abis.mjs reads forge's compiled
# artifacts to emit `as const` ABI .ts files. Without that, `gen_abis` writes
# an empty/missing abis/ and the downstream `tsc -p tsconfig.json` for
# @oxide/l1-contracts fails resolution.
#
# Multi-stage:
#   builder — yarn install + build the dependency chain
#             (l1-contracts → tee-attestation → tee → oxide-client → scripts),
#             then `yarn workspaces focus @oxide/scripts --production` to
#             prune dev deps from the closure.
#   runtime — slim Node base with the pruned node_modules + each workspace's
#             compiled dest. No yarn, no source.

# ---------- Stage 1: builder ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS builder
WORKDIR /repo

ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# python3 / make / g++ / git: same set the enclave Dockerfile uses; some
# transitive @aztec deps build native modules during `yarn install`.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare yarn@4.5.2 --activate

# Workspace skeleton. Every workspace's package.json must be visible so
# `yarn install --immutable` agrees with the lockfile, even for workspaces
# whose source we never copy.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
COPY yarn-project/.yarn /repo/yarn-project/.yarn
COPY yarn-project/end-to-end-oxide/package.json /repo/yarn-project/end-to-end-oxide/package.json
COPY yarn-project/tee-local/package.json /repo/yarn-project/tee-local/package.json
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json

# Workspaces whose source we actually need to build for @oxide/scripts'
# runtime closure. oxide-client imports from @oxide/escape-door-proof at
# compile time, so its source is needed even though scripts doesn't depend
# on it directly.
COPY yarn-project/tee-attestation /repo/yarn-project/tee-attestation
COPY yarn-project/tee /repo/yarn-project/tee
COPY yarn-project/tee-enclave /repo/yarn-project/tee-enclave
COPY yarn-project/escape-door-proof /repo/yarn-project/escape-door-proof
COPY yarn-project/l1-contracts /repo/yarn-project/l1-contracts
COPY yarn-project/oxide-client /repo/yarn-project/oxide-client
COPY yarn-project/scripts /repo/yarn-project/scripts

# Forge artifacts — yarn-project/l1-contracts/scripts/gen_abis.mjs reads
# `l1-contracts/out/` and writes typed ABI .ts files into
# yarn-project/l1-contracts/src/abis/. See the build prerequisite at the top
# of this file; the workflow runs `forge build` before `docker build`.
COPY l1-contracts/out /repo/l1-contracts/out

# Compiled noir artifacts. Two TS workspaces static-import compiled JSON with
# literal relative paths (so the path layout MUST be preserved):
#   - @oxide/escape-door-proof  → asserted_token_escape_door/target/*.json
#   - @oxide/scripts (deploy_bridge, setup) → asserted_token_contract/target/*.json
# cd-dev's build-circuits job produces both; push-images downloads them into
# this layout before invoking docker build.
COPY noir-projects/asserted_token_escape_door/target/asserted_token_escape_door.json \
     /repo/noir-projects/asserted_token_escape_door/target/asserted_token_escape_door.json
COPY noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedToken.json \
     /repo/noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedToken.json

RUN cd yarn-project && \
    yarn install --immutable && \
    node l1-contracts/scripts/gen_abis.mjs && \
    yarn workspace @oxide/tee-attestation build && \
    yarn workspace @oxide/tee build && \
    yarn workspace @oxide/escape-door-proof build && \
    yarn workspace @oxide/l1-contracts build && \
    yarn workspace @oxide/oxide-client build && \
    yarn workspace @oxide/tee-enclave build && \
    yarn workspace @oxide/scripts build && \
    yarn workspaces focus @oxide/scripts --production

# ---------- Stage 2: runtime ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS runtime
WORKDIR /app

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# Pruned dep tree + compiled JS. node_modules here is the output of
# `yarn workspaces focus @oxide/scripts --production` in the builder, so it
# contains only the runtime closure. Workspace dirs are copied alongside so
# the `node_modules/@oxide/*` symlinks resolve at runtime.
COPY --from=builder /repo/yarn-project/node_modules /app/yarn-project/node_modules
COPY --from=builder /repo/yarn-project/tee-attestation/package.json /app/yarn-project/tee-attestation/package.json
COPY --from=builder /repo/yarn-project/tee-attestation/dest /app/yarn-project/tee-attestation/dest
COPY --from=builder /repo/yarn-project/tee/package.json /app/yarn-project/tee/package.json
COPY --from=builder /repo/yarn-project/tee/dest /app/yarn-project/tee/dest
COPY --from=builder /repo/yarn-project/tee-enclave/package.json /app/yarn-project/tee-enclave/package.json
COPY --from=builder /repo/yarn-project/tee-enclave/dest /app/yarn-project/tee-enclave/dest
COPY --from=builder /repo/yarn-project/escape-door-proof/package.json /app/yarn-project/escape-door-proof/package.json
COPY --from=builder /repo/yarn-project/escape-door-proof/dest /app/yarn-project/escape-door-proof/dest
COPY --from=builder /repo/yarn-project/l1-contracts/package.json /app/yarn-project/l1-contracts/package.json
COPY --from=builder /repo/yarn-project/l1-contracts/dest /app/yarn-project/l1-contracts/dest
COPY --from=builder /repo/yarn-project/oxide-client/package.json /app/yarn-project/oxide-client/package.json
COPY --from=builder /repo/yarn-project/oxide-client/dest /app/yarn-project/oxide-client/dest
COPY --from=builder /repo/yarn-project/scripts/package.json /app/yarn-project/scripts/package.json
COPY --from=builder /repo/yarn-project/scripts/dest /app/yarn-project/scripts/dest

WORKDIR /app/yarn-project/scripts

# No ENTRYPOINT — callers pick the entry. The cd-dev deploy-bridge and
# register-enclave jobs (Batch D) will invoke specific scripts like:
#   docker run … oxide-scripts:<tag> node dest/deploy/deploy_bridge.js --env dev
# Default to a no-op so `docker run oxide-scripts` doesn't accidentally pick
# an arbitrary script.
CMD ["node", "-e", "console.error('oxide-scripts: pass a specific entry, e.g. node dest/deploy/deploy_bridge.js'); process.exit(64)"]
