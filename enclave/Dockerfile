# Build context = repo root.
# Multi-stage: builder runs yarn install + tee package build under Linux/musl;
# runtime is a slim image that hosts the compiled JS, the NSM helper, and a
# socat bridge from VSOCK to TCP loopback. No KMS, no outbound network.

# ---------- Stage 1: builder ----------
FROM node:20-alpine AS builder
WORKDIR /repo

RUN apk add --no-cache python3 make g++ git

# Cache-busting hash over enclave-relevant source. Pass as:
#   --build-arg SOURCE_HASH=$(find yarn-project/tee/src enclave -type f | sort | xargs sha256sum | sha256sum | cut -d' ' -f1)
ARG SOURCE_HASH=dev
RUN echo "source_hash=${SOURCE_HASH}" > /tmp/.source-hash

# Copy yarn workspace skeleton + the vendored aztec_packages the tee deps link: into.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
COPY yarn-project/.yarn /repo/yarn-project/.yarn
COPY yarn-project/tee /repo/yarn-project/tee
COPY yarn-project/tee-enclave /repo/yarn-project/tee-enclave
COPY aztec_packages /repo/aztec_packages

# Build only the two workspace packages the enclave needs. Yarn workspaces require all workspace
# package.json files to be present even for a partial build, but with `nodeLinker: node-modules`
# yarn won't try to build sibling workspaces unless asked.
RUN cd yarn-project && \
    corepack enable && corepack prepare yarn@4.5.2 --activate && \
    yarn install --immutable && \
    yarn workspace @oxide/tee build && \
    yarn workspace @oxide/tee-enclave build

# ---------- Stage 2: runtime ----------
FROM node:20-alpine AS runtime
WORKDIR /app

# socat bridges VSOCK→TCP for the inbound RPC; gcc/musl-dev temporarily for nsm-attest.
RUN apk add --no-cache socat gcc musl-dev curl
COPY enclave/nsm-attest.c /tmp/nsm-attest.c
RUN gcc -static -O2 -o /usr/bin/nsm-attest /tmp/nsm-attest.c && \
    rm /tmp/nsm-attest.c && \
    apk del gcc musl-dev

# Pre-download Barretenberg CRS data so bb.js WASM has no runtime network dependency.
# Same URLs as the ~/nitro-enclave reference.
RUN mkdir -p /app/.bb-crs && \
    curl -sf -o /app/.bb-crs/bn254_g2.dat "https://crs.aztec-cdn.foundation/g2.dat" && \
    curl -sf -H "Range: bytes=0-127" -o /app/.bb-crs/bn254_g1.dat "https://crs.aztec-cdn.foundation/g1.dat" && \
    curl -sf -o /app/.bb-crs/grumpkin_g1.flat.dat "https://crs.aztec-cdn.foundation/grumpkin_g1.dat" && \
    apk del curl
ENV CRS_PATH=/app/.bb-crs

# Bring in the built packages + the dependency graph (aztec_packages + workspace node_modules).
COPY --from=builder /repo/yarn-project/tee/dest /app/yarn-project/tee/dest
COPY --from=builder /repo/yarn-project/tee/package.json /app/yarn-project/tee/package.json
COPY --from=builder /repo/yarn-project/tee-enclave/dest /app/yarn-project/tee-enclave/dest
COPY --from=builder /repo/yarn-project/tee-enclave/package.json /app/yarn-project/tee-enclave/package.json
COPY --from=builder /repo/yarn-project/node_modules /app/yarn-project/node_modules
COPY --from=builder /repo/aztec_packages /app/aztec_packages

# Strip native bb.js binaries — force the WASM fallback path (Alpine/musl glibc mismatch).
RUN find /app -path '*/bb.js/build/*' -name 'bb' -delete 2>/dev/null || true && \
    find /app -name 'nodejs_module.node' -delete 2>/dev/null || true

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
