# Build context = repo root. The repo's .dockerignore keeps the context small (no
# node_modules, no aztec_packages/cpp/noir/spartan/etc).
#
# Multi-stage: builder runs yarn install + tee package build under Linux/glibc
# (Debian-slim — Alpine/musl breaks @crate-crypto/node-eth-kzg, which is pulled in
# transitively via @aztec/stdlib → @aztec/blob-lib and only ships glibc binaries);
# runtime is a slim image that hosts the compiled JS, the NSM helper, and a
# socat bridge from VSOCK to TCP loopback. No KMS, no outbound network.

# ---------- Stage 1: builder ----------
FROM node:24-slim AS builder
WORKDIR /repo

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Activate the pinned yarn version once, up front. All three `yarn install`s below depend on it.
RUN corepack enable && corepack prepare yarn@4.5.2 --activate

# Cache-busting hash over enclave-relevant source. Pass as:
#   --build-arg SOURCE_HASH=$(find yarn-project/tee/src enclave -type f | sort | xargs sha256sum | sha256sum | cut -d' ' -f1)
ARG SOURCE_HASH=dev
RUN echo "source_hash=${SOURCE_HASH}" > /tmp/.source-hash

# Copy yarn workspace skeleton + the slices of aztec_packages the enclave actually needs.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
COPY yarn-project/.yarn /repo/yarn-project/.yarn
# Every workspace's package.json must be visible so `yarn install --immutable` sees a workspace
# tree that matches the lockfile. Source for non-enclave workspaces is intentionally NOT copied —
# only their deps are resolved, and only @oxide/tee + @oxide/tee-enclave actually get built.
COPY yarn-project/end-to-end-oxide/package.json /repo/yarn-project/end-to-end-oxide/package.json
COPY yarn-project/escape-door-proof/package.json /repo/yarn-project/escape-door-proof/package.json
COPY yarn-project/l1-contracts/package.json /repo/yarn-project/l1-contracts/package.json
COPY yarn-project/oxide-client/package.json /repo/yarn-project/oxide-client/package.json
COPY yarn-project/scripts/package.json /repo/yarn-project/scripts/package.json
COPY yarn-project/tee-attestation/package.json /repo/yarn-project/tee-attestation/package.json
COPY yarn-project/tee-local/package.json /repo/yarn-project/tee-local/package.json
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json
COPY yarn-project/tee /repo/yarn-project/tee
COPY yarn-project/tee-enclave /repo/yarn-project/tee-enclave
# Only the slices of aztec_packages the enclave links into. cpp/spartan/playground/etc are
# excluded by .dockerignore. Their pre-built dest/ dirs ship as-is (TypeScript output, no
# platform-specific bits — node_modules is rebuilt fresh below).
COPY aztec_packages/yarn-project /repo/aztec_packages/yarn-project
COPY aztec_packages/barretenberg/ts /repo/aztec_packages/barretenberg/ts
# noir/packages/* — all five portal:/file: targets that aztec_packages/yarn-project
# depends on (acvm_js, noir_codegen, noir_js, noirc_abi, types). ~7.7 MB total.
COPY aztec_packages/noir/packages /repo/aztec_packages/noir/packages

# Install dependencies linux-native, in-tree. .yarn/cache is offline so neither needs the network.
RUN cd aztec_packages/barretenberg/ts && yarn install --immutable
RUN cd aztec_packages/yarn-project && yarn install --immutable

# Build only the two workspace packages the enclave needs. Yarn workspaces require all workspace
# package.json files to be present even for a partial build, but with `nodeLinker: node-modules`
# yarn won't try to build sibling workspaces unless asked.
RUN cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/tee build && \
    yarn workspace @oxide/tee-enclave build

# ---------- Stage 2: runtime ----------
FROM node:24-slim AS runtime
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      socat curl ca-certificates \
      iproute2 \
    && rm -rf /var/lib/apt/lists/*
# iproute2: provides `ip`, used by start.sh to bring loopback up. Without it the enclave's
# internal socat can't connect to 127.0.0.1:5001 (the Node app), so the operator's request
# vanishes silently — "Network is unreachable".

# Build nsm-attest in a throwaway gcc layer.
COPY enclave/nsm-attest.c /tmp/nsm-attest.c
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev \
    && gcc -static -O2 -o /usr/bin/nsm-attest /tmp/nsm-attest.c \
    && apt-get purge -y gcc libc6-dev && apt-get autoremove -y \
    && rm /tmp/nsm-attest.c && rm -rf /var/lib/apt/lists/*

# Pre-download Barretenberg CRS data so bb.js WASM has no runtime network dependency.
# 128 bytes of BN254 G1 (the minimum bb.js will accept once getDefaultSrsSize is overridden
# to 1 in main.ts), full BN254 G2, and the full Grumpkin G1 (~4 MB; bb.js loads it whole
# regardless of srsSize).
RUN mkdir -p /app/.bb-crs && \
    curl -sf -o /app/.bb-crs/bn254_g2.dat "https://crs.aztec-cdn.foundation/g2.dat" && \
    curl -sf -H "Range: bytes=0-127" -o /app/.bb-crs/bn254_g1.dat "https://crs.aztec-cdn.foundation/g1.dat" && \
    curl -sf -o /app/.bb-crs/grumpkin_g1.flat.dat "https://crs.aztec-cdn.foundation/grumpkin_g1.dat" && \
    apt-get purge -y curl && apt-get autoremove -y
ENV CRS_PATH=/app/.bb-crs

# Bring in the built packages + the dependency graph (aztec_packages + workspace node_modules).
COPY --from=builder /repo/yarn-project/tee/dest /app/yarn-project/tee/dest
COPY --from=builder /repo/yarn-project/tee/package.json /app/yarn-project/tee/package.json
COPY --from=builder /repo/yarn-project/tee-enclave/dest /app/yarn-project/tee-enclave/dest
COPY --from=builder /repo/yarn-project/tee-enclave/package.json /app/yarn-project/tee-enclave/package.json
COPY --from=builder /repo/yarn-project/node_modules /app/yarn-project/node_modules
COPY --from=builder /repo/aztec_packages /app/aztec_packages

# Force bb.js to use the WASM backend by deleting the native `bb` binary and the NAPI stub.
# bb.js's backend selector falls through to WASM when neither is found. The shipped native
# binary has dynamic library deps that aren't present in the slim base image, so spawning it
# would fail with "Native backend process exited with code 1" mid-request.
# The two `find -path` patterns cover both bb.js packaging layouts: barretenberg/ts/build/<arch>/bb
# and bb.js/build/<arch>/bb.
RUN find /app -path '*/barretenberg/ts/build/*' -name 'bb' -type f -delete 2>/dev/null || true && \
    find /app -path '*/bb.js/build/*' -name 'bb' -type f -delete 2>/dev/null || true && \
    find /app -name 'nodejs_module.node' -delete 2>/dev/null || true && \
    echo "── post-delete: any bb binaries left? ──" && \
    find /app -name 'bb' -type f -executable

ENV HARDWARE_CONCURRENCY=1
ENV OXIDE_TEE_LISTEN_PORT=5001
ENV OXIDE_TEE_VSOCK_LISTEN_PORT=5000

# Bridge context — REQUIRED. Baked into the EIF at build time so it ends up inside PCR0;
# the enclave reads these at boot to construct the BridgeContext it generates keys against.
# Each bridge gets its own EIF (its own PCR0); rebuilds to switch bridges are required.
# Names match scripts/.env so a single .env can drive both the enclave and the operator.
# The protocol-wide constant secret is hardcoded in @oxide/tee/types.ts (not a build arg).
ARG PORTAL_ADDRESS
ARG L1_CHAIN_ID
ARG L2_TOKEN_ADDRESS
ARG ROLLUP_VERSION
ENV PORTAL_ADDRESS=${PORTAL_ADDRESS}
ENV L1_CHAIN_ID=${L1_CHAIN_ID}
ENV L2_TOKEN_ADDRESS=${L2_TOKEN_ADDRESS}
ENV ROLLUP_VERSION=${ROLLUP_VERSION}

COPY enclave/start.sh /app/start.sh
RUN chmod +x /app/start.sh
CMD ["/app/start.sh"]
