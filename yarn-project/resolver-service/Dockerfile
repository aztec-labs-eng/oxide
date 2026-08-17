# Build context = repo root.
#
# PREREQUISITE: build from a bootstrapped tree.
#
# Base Debian trixie, for native bb backend.

# The revision named by `noir_version` in the pinned resolver circuit. The acvm stage builds the witness solver from
# it, and the solver deserializes that artifact's bytecode — the ACIR format is not stable across revisions.
ARG NOIR_REV=c57152f91260ecdb9faad4efc20abb14b6d2ece7

# ---------- Stage 0: acvm ----------
# The witness solver. Noir ships no acvm binary in any release, so it is built here; without it the gateway falls
# back to the wasm solver noir_js bundles, which costs ~0.4 s more per resolve.
FROM rust:1.89-trixie@sha256:57407b378b2b6e07b48a6135a20c87cc22ea6e249c0acf6cb1833ead3cf116e9 AS acvm
ARG NOIR_REV
WORKDIR /noir
# Noir stamps its build with the checked-out commit; a source tarball has no .git, so the revision is handed over
# explicitly and the build script skips looking for one.
ENV GIT_COMMIT=${NOIR_REV} GIT_DIRTY=false
RUN curl -sfL "https://github.com/noir-lang/noir/archive/${NOIR_REV}.tar.gz" | tar xz --strip-components=1 \
    && cargo build --release -p acvm_cli \
    && strip target/release/acvm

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
COPY yarn-project/tee-router/package.json /repo/yarn-project/tee-router/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json

# Full source for the build graph only.
COPY yarn-project/telemetry /repo/yarn-project/telemetry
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

# Install, then build the dependency chain. noir-contracts.js codegen (`yarn generate` → aztec:builder
# → bb) needs a full CRS and is a host/bootstrap concern, so we don't regenerate it here: its prebuilt
# `src/` + `artifacts/` are copied in (only `dest/` is .dockerignored), and we just `tsc`-compile them.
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

# Copy the built, pruned workspace.
COPY --from=builder /repo/yarn-project /repo/yarn-project

# resolver-proof loads the pinned circuit JSON at runtime from /repo/noir-projects/...
COPY --from=builder /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json

COPY --from=acvm /noir/target/release/acvm /usr/local/bin/acvm
ENV OXIDE_RESOLVER_ACVM_BINARY_PATH=/usr/local/bin/acvm
# A solver built from the wrong revision fails on the first resolve, long after the deploy's health check passed.
ARG NOIR_REV
RUN node -e "const c = require('/repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json'); \
      if (!c.noir_version.endsWith(process.env.NOIR_REV)) \
        throw new Error('circuit built by ' + c.noir_version + ', acvm from ' + process.env.NOIR_REV);"

CMD ["node", "resolver-service/dest/main.js"]
