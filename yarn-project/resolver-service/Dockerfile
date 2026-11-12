# Build context = repo root.
#
# PREREQUISITE: build from a bootstrapped tree.
#
# Base Debian trixie, for native bb backend.

# ---------- Stage 0: noir-execute ----------
# The witness solver, from the noir release that yarn-project/resolver-proof/scripts/install-noir-execute.sh pins.
# Without it the gateway falls back to the wasm solver noir_js bundles.
FROM node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS noir-execute
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 yarn-project/resolver-proof/scripts/install-noir-execute.sh /install-noir-execute.sh
RUN bash /install-noir-execute.sh /usr/local/bin/noir-execute

# ---------- Stage 1: builder ----------
FROM node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS dependencies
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

# Copy every workspace manifest so Yarn resolves the full locked graph.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml /repo/yarn-project/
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

RUN cd yarn-project && yarn install --immutable

FROM dependencies AS resolver-build

COPY yarn-project/tsconfig.base.json /repo/yarn-project/tsconfig.base.json

# Copy the resolver build graph after dependencies are installed.
COPY yarn-project/telemetry /repo/yarn-project/telemetry
COPY yarn-project/oxide-lib-tee /repo/yarn-project/oxide-lib-tee
COPY yarn-project/oxide-lib /repo/yarn-project/oxide-lib
COPY yarn-project/l1-contracts /repo/yarn-project/l1-contracts
COPY yarn-project/refund-proof /repo/yarn-project/refund-proof
COPY yarn-project/noir-contracts.js /repo/yarn-project/noir-contracts.js
COPY yarn-project/oxide-client /repo/yarn-project/oxide-client
COPY yarn-project/resolver-lib /repo/yarn-project/resolver-lib
COPY yarn-project/resolver-proof /repo/yarn-project/resolver-proof
COPY yarn-project/watcher-lib /repo/yarn-project/watcher-lib
COPY yarn-project/resolver-service /repo/yarn-project/resolver-service
COPY noir-projects /repo/noir-projects

# These generated bindings come from the host's pinned contract builds. Fail
# early if the preparation step was skipped; codegen cannot safely use an
# unpinned contract artifact from a registry.
RUN test -f yarn-project/noir-contracts.js/src/Broadcaster.ts && \
    test -f yarn-project/noir-contracts.js/src/OxideToken.ts && \
    test -f yarn-project/l1-contracts/src/abis/NameRegistry.ts && \
    test -f noir-projects/frozen_deposits_refund/target/frozen_deposits_refund.json && \
    test -f noir-projects/frozen_notes_refund/target/frozen_notes_refund.json && \
    test -f noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json && \
    test -f noir-projects/resolver_circuit/pinned/resolver_circuit.json

# Build the dependency chain. noir-contracts.js codegen (`yarn generate` → aztec:builder
# → bb) needs a full CRS and is a host/bootstrap concern, so we don't regenerate it here: its prebuilt
# `src/` + `artifacts/` are copied in (only `dest/` is .dockerignored), and we just `tsc`-compile them.
RUN cd yarn-project && \
    yarn workspace @oxide/telemetry build && \
    yarn workspace @oxide/oxide-lib-tee build && \
    yarn workspace @oxide/oxide-lib build && \
    yarn workspace @oxide/l1-contracts build:release && \
    yarn workspace @oxide/refund-proof build && \
    (cd noir-contracts.js && ../node_modules/.bin/tsc -p tsconfig.json) && \
    yarn workspace @oxide/oxide-client build && \
    yarn workspace @oxide/resolver-lib build && \
    yarn workspace @oxide/resolver-proof build && \
    yarn workspace @oxide/watcher-lib build && \
    yarn workspace @oxide/resolver-service build

FROM resolver-build AS builder
RUN cd yarn-project && yarn workspaces focus @oxide/resolver-service --production

# ---------- Stage 2: runtime ----------
FROM node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS runtime-base
WORKDIR /repo/yarn-project

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    NODE_ENV=production

# Bake the Barretenberg CRS. The native bb backend manages its own CRS from CRS_PATH, and given only a compressed G1
# it decompresses and WRITES a cache — impossible on a read-only filesystem — so the UNCOMPRESSED ranged G1 is baked
# instead. 2^19 + 1 points at 64 B/pt covers the 2^18-gate resolver circuit; sizes are asserted so a truncated or
# redirected fetch fails the build rather than the first proof.
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && mkdir -p /repo/.bb-crs /repo/.rds-ca \
    && curl -sf -o /repo/.bb-crs/bn254_g2.dat "https://crs.aztec-cdn.foundation/g2.dat" \
    && curl -sf -H "Range: bytes=0-33554495" -o /repo/.bb-crs/bn254_g1.dat "https://crs.aztec-cdn.foundation/g1.dat" \
    && curl -sf -o /repo/.bb-crs/grumpkin_g1_v2.flat.dat "https://crs.aztec-cdn.foundation/grumpkin_g1_v2.dat" \
    && test "$(stat -c%s /repo/.bb-crs/bn254_g2.dat)" = 128 \
    && test "$(stat -c%s /repo/.bb-crs/bn254_g1.dat)" = 33554496 \
    && test "$(stat -c%s /repo/.bb-crs/grumpkin_g1_v2.flat.dat)" = 16777216 \
    # The store's TLS is verified against this bundle, not against the public roots, so a store cert rotation within
    # AWS still validates and a substituted endpoint does not. Two PKIs have to be trusted: instance endpoints present
    # certs from the RDS CAs, proxy endpoints present certs from Amazon Trust Services, and the store is reached
    # through the proxy.
    && curl -sf -o /repo/.rds-ca/store-ca-bundle.pem "https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem" \
    && curl -sf -o /tmp/ats-roots.pem "https://www.amazontrust.com/repository/AmazonRootCA1.pem" \
    && curl -sf "https://www.amazontrust.com/repository/SFSRootCAG2.pem" >> /tmp/ats-roots.pem \
    # Exactly the two Amazon Trust Services roots the proxy's chain terminates at; without them a proxy connection
    # fails verification with "unable to get local issuer certificate".
    && test "$(grep -c 'BEGIN CERTIFICATE' /tmp/ats-roots.pem)" = 2 \
    && cat /tmp/ats-roots.pem >> /repo/.rds-ca/store-ca-bundle.pem \
    && rm /tmp/ats-roots.pem \
    && grep -q "BEGIN CERTIFICATE" /repo/.rds-ca/store-ca-bundle.pem \
    && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
ENV CRS_PATH=/repo/.bb-crs \
    OXIDE_RESOLVER_DB_CA_PATH=/repo/.rds-ca/store-ca-bundle.pem

# Lambda Web Adapter: translates the Lambda invoke into an HTTP request against the app's own listener, so the same
# image serves EC2 and Lambda with one HTTP layer. Inert outside Lambda (nothing runs /opt/extensions there).
COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0@sha256:3a108c4ceee9e0346a61fc0fc7085017945c664be4eaa2925855b8dd2467227b /lambda-adapter /opt/extensions/lambda-adapter
ENV AWS_LWA_PORT=8081 \
    AWS_LWA_READINESS_CHECK_PATH=/health

COPY --from=noir-execute /usr/local/bin/noir-execute /usr/local/bin/noir-execute
ENV OXIDE_RESOLVER_NOIR_EXECUTE_BINARY_PATH=/usr/local/bin/noir-execute

FROM runtime-base AS runtime

# Copy the built, pruned workspace.
COPY --from=builder /repo/yarn-project /repo/yarn-project

# resolver-proof loads the pinned circuit JSON at runtime from /repo/noir-projects/... and points noir-execute at it.
COPY --from=builder /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json

# Each BB package must select its own native binary. A shared BB_BINARY_PATH makes the v6 wallet use the v5 prover.

CMD ["node", "resolver-service/dest/main.js"]
