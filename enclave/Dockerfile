# Build context = repo root. The repo's .dockerignore keeps the context small (no node_modules).
#
# Three stages:
#   1. nsm-attest-builder: compiles the Rust NSM attestation helper to a static
#      musl binary that the runtime stage COPYs into /usr/bin/nsm-attest.
#   2. builder: runs yarn install + oxide-lib/tee-enclave build under Linux/glibc
#      (Debian-slim — Alpine/musl breaks @crate-crypto/node-eth-kzg, which is
#      pulled in transitively via @aztec/stdlib → @aztec/blob-lib and only ships
#      glibc binaries).
#   3. runtime: slim image hosting the compiled JS, the NSM helper, and a socat
#      bridge from VSOCK to TCP loopback. No KMS, no outbound network.

# Debian snapshot pins, shared by all three stages. Every apt-get below resolves against these
# dated snapshot.debian.org archives instead of the live mirrors, so the package set (toolchain
# included: g++ builds native node modules, musl-tools links nsm-attest) cannot drift with a
# mirror update and silently change PCR0. The timestamps are canonical snapshot names (the
# service 302s near-misses; canonical names keep the URLs stable). Rotate both together.
ARG DEBIAN_SNAPSHOT=20260731T202417Z
ARG DEBIAN_SECURITY_SNAPSHOT=20260731T213502Z

# ---------- Stage 1: nsm-attest builder (Rust → static musl binary) ----------
# Base image pinned by manifest-list digest, same convention as the node pin below (pull the
# tag, copy the `Digest:` line, paste over). The toolchain channel is *also* pinned in
# enclave/nsm-attest/rust-toolchain.toml; keep the two in lockstep so `cargo` doesn't fetch an
# unexpected toolchain mid-build. rustup's `target add` below fetches the version-addressed
# musl rust-std from static.rust-lang.org and hash-checks it against the 1.83.0 channel
# manifest, so its bytes are frozen by the toolchain pin.
FROM rust:1.83-slim-bookworm@sha256:540c902e99c384163b688bbd8b5b8520e94e7731b27f7bd0eaa56ae1960627ab AS nsm-attest-builder
WORKDIR /build
ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    CARGO_NET_OFFLINE=false \
    CARGO_TERM_COLOR=never

# Point apt at the dated snapshot (see the ARG block up top). Check-Valid-Until must be off:
# snapshotted Release files expire after about two weeks. Retries soften snapshot.debian.org's
# rate limiting. The -security URI is rewritten first because the plain URI is its substring.
# http, not https: the slim images ship no ca-certificates at this point, and apt's GPG
# verification of the (snapshotted, hence frozen) Release files is the integrity mechanism.
ARG DEBIAN_SNAPSHOT
ARG DEBIAN_SECURITY_SNAPSHOT
RUN sed -i \
        -e "s|http://deb.debian.org/debian-security|http://snapshot.debian.org/archive/debian-security/${DEBIAN_SECURITY_SNAPSHOT}|" \
        -e "s|http://deb.debian.org/debian|http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}|" \
        /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\n' > /etc/apt/apt.conf.d/80-snapshot

# musl-tools provides the musl-gcc linker the x86_64-unknown-linux-musl target uses.
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add x86_64-unknown-linux-musl

# Copy crate sources (Cargo.lock is committed for deterministic dependency resolution).
COPY enclave/nsm-attest /build/

# --locked refuses to update Cargo.lock; --frozen additionally refuses to access the
# network for resolution. We let cargo fetch crates from crates.io against the locked
# versions, but never resolve a different version than what's pinned.
RUN cargo build --release --target x86_64-unknown-linux-musl --locked

# ---------- Stage 2: workspace builder (Node) ----------
# Base image pinned by manifest-list digest so a Hub re-tag of `node:24-slim` can't
# silently re-flow the build. To rotate: pull `node:24-slim`, take the top-level
# `Digest:` line, paste below, run enclave/test/reproduce.sh to confirm the EIF
# sha256 (and PCR0, on a Nitro host) still match. Last rotated 2026-05-19.
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS builder
WORKDIR /repo

# Dated apt snapshot, same mechanics as the rust stage (see the comment there).
ARG DEBIAN_SNAPSHOT
ARG DEBIAN_SECURITY_SNAPSHOT
RUN sed -i \
        -e "s|http://deb.debian.org/debian-security|http://snapshot.debian.org/archive/debian-security/${DEBIAN_SECURITY_SNAPSHOT}|" \
        -e "s|http://deb.debian.org/debian|http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}|" \
        /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\n' > /etc/apt/apt.conf.d/80-snapshot

# Reproducibility envelope. SOURCE_DATE_EPOCH is consumed by Debian's apt tooling
# and Node's bundler outputs to stamp deterministic mtimes; the locale + TZ pins
# keep `sort`, `find`, and any tool that prints dates/strings consistent across
# runners. Pass SOURCE_DATE_EPOCH from build.sh (default 0 = epoch, which is good
# enough for byte-identical builds of the same SHA).
ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Activate the pinned yarn version once, up front. All three `yarn install`s below depend on it.
# The +sha512 suffix makes corepack verify the fetched yarn bundle against a committed hash. The
# pin must live in the spec itself: `corepack prepare` runs before any package.json exists here,
# and it ignores the packageManager field's hash anyway.
RUN corepack enable && corepack prepare 'yarn@4.5.2+sha512.570504f67349ef26d2d86a768dc5ec976ead977aa086b0bb4237e97d5db7ae5c620f9f0e0edf3ea5047205063faff102bf2a2d778664a94eaaa1085ad483fe2e' --activate

# Copy yarn workspace skeleton. @aztec/* deps come from npm, not a submodule.
# yarn itself comes from corepack (above); the repo commits no .yarn/ releases,
# plugins, or file patches, so there is nothing under .yarn/ to copy.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
# Every workspace's package.json must be visible so `yarn install --immutable` sees a workspace
# tree that matches the lockfile. Source for non-enclave workspaces is intentionally NOT copied —
# only their deps are resolved, and only @oxide/oxide-lib + @oxide/tee-enclave actually get built.
COPY yarn-project/account-service/package.json /repo/yarn-project/account-service/package.json
COPY yarn-project/atlatl-js/package.json /repo/yarn-project/atlatl-js/package.json
COPY yarn-project/atlatl-oxide/package.json /repo/yarn-project/atlatl-oxide/package.json
COPY yarn-project/deploy-lib/package.json /repo/yarn-project/deploy-lib/package.json
COPY yarn-project/end-to-end/package.json /repo/yarn-project/end-to-end/package.json
COPY yarn-project/l1-contracts/package.json /repo/yarn-project/l1-contracts/package.json
COPY yarn-project/noir-contracts.js/package.json /repo/yarn-project/noir-contracts.js/package.json
COPY yarn-project/oxide-client/package.json /repo/yarn-project/oxide-client/package.json
COPY yarn-project/oxide-relayer/package.json /repo/yarn-project/oxide-relayer/package.json
COPY yarn-project/telemetry/package.json /repo/yarn-project/telemetry/package.json
COPY yarn-project/refund-proof/package.json /repo/yarn-project/refund-proof/package.json
COPY yarn-project/resolver-lib/package.json /repo/yarn-project/resolver-lib/package.json
COPY yarn-project/resolver-proof/package.json /repo/yarn-project/resolver-proof/package.json
COPY yarn-project/resolver-service/package.json /repo/yarn-project/resolver-service/package.json
COPY yarn-project/scripts/package.json /repo/yarn-project/scripts/package.json
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json
COPY yarn-project/tee-registrar/package.json /repo/yarn-project/tee-registrar/package.json
COPY yarn-project/tee-router/package.json /repo/yarn-project/tee-router/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json
COPY yarn-project/oxide-lib /repo/yarn-project/oxide-lib
COPY yarn-project/tee-enclave /repo/yarn-project/tee-enclave

# Install + build the workspace packages the enclave needs (oxide-lib → tee-enclave), then prune
# `node_modules` down to the runtime closure of @oxide/oxide-lib + @oxide/tee-enclave. The runtime
# stage just COPYs the pruned `node_modules` from here — no second `yarn install`, no workspace
# skeleton to ship.
#
# Order matters: full install first (TS toolchain needed for `yarn build`), then `focus
# --production` removes devDependencies of the focused workspaces AND deps of every other
# workspace. Resolved against the same yarn.lock so versions stay pinned identically.
# node-gyp postinstalls run python; its implicit .pyc caches embed source mtimes, so keep them out
# of node_modules entirely.
ENV PYTHONDONTWRITEBYTECODE=1
RUN cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/oxide-lib build && \
    yarn workspace @oxide/tee-enclave build && \
    yarn workspaces focus @oxide/oxide-lib @oxide/tee-enclave --production

# ---------- Stage 3: runtime ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS runtime
WORKDIR /app

ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# apt/dpkg logs embed wall-clock timestamps; disable them up front so every apt layer below is
# reproducible.
RUN echo 'log /dev/null' >> /etc/dpkg/dpkg.cfg && \
    printf 'Dir::Log::History "";\nDir::Log::Terminal "";\nDir::Log::Planner "";\n' > /etc/apt/apt.conf.d/no-log

# Dated apt snapshot, same mechanics as the rust stage (see the comment there). This stage's
# packages land directly in the EIF filesystem, so this pin is the one PCR0 feels most.
ARG DEBIAN_SNAPSHOT
ARG DEBIAN_SECURITY_SNAPSHOT
RUN sed -i \
        -e "s|http://deb.debian.org/debian-security|http://snapshot.debian.org/archive/debian-security/${DEBIAN_SECURITY_SNAPSHOT}|" \
        -e "s|http://deb.debian.org/debian|http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}|" \
        /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\n' > /etc/apt/apt.conf.d/80-snapshot

RUN apt-get update && apt-get install -y --no-install-recommends \
      socat curl ca-certificates \
      iproute2 \
    && rm -rf /var/lib/apt/lists/* && rm -f /var/cache/ldconfig/aux-cache
# iproute2: provides `ip`, used by start.sh to bring loopback up. Without it the enclave's
# internal socat can't connect to 127.0.0.1:5001 (the Node app), so the operator's request
# vanishes silently — "Network is unreachable".

# nsm-attest + nsm-describe-pcrs are built in the Rust stage as statically linked
# musl binaries and COPYed in here. No toolchain ships in the runtime image.
# nsm-attest:          produces the boot attestation document on stdin/stdout.
# nsm-describe-pcrs:   defense-in-depth check that PCRs 0..2 are locked at boot.
COPY --from=nsm-attest-builder /build/target/x86_64-unknown-linux-musl/release/nsm-attest /usr/bin/nsm-attest
COPY --from=nsm-attest-builder /build/target/x86_64-unknown-linux-musl/release/nsm-describe-pcrs /usr/bin/nsm-describe-pcrs

# Pre-download Barretenberg CRS data so bb.js WASM has no runtime network dependency.
# 128 bytes of BN254 G1 (the minimum bb.js will accept once getDefaultSrsSize is overridden
# to 1 in start.ts), full BN254 G2, and the full Grumpkin G1 v2 flat file (16 MB; bb.js reads only
# grumpkin_g1_v2.flat.dat and loads it whole regardless of srsSize).
#
# The committed sha256s make the CDN a verified input instead of a silent PCR0 one: without
# them, a content change (or an edge that stops honoring the 128-byte Range request; the G1
# hash covers the as-served slice) would drift the image with nothing failing. To rotate:
# download the new files, sha256sum them, update the ARGs, republish PCR0.
ARG CRS_BN254_G2_SHA256=01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f
ARG CRS_BN254_G1_SLICE_SHA256=c31e48521dee7e67349c230e835a69dd4afd6d306a4a3a2d94b8ad4d8726e6c2
ARG CRS_GRUMPKIN_G1_SHA256=87fe782860dd58f09a81f797b56346398aabe6e0ed98e0a5ccf14604dd8baee2
RUN mkdir -p /app/.bb-crs && \
    curl -sf -o /app/.bb-crs/bn254_g2.dat "https://crs.aztec-cdn.foundation/g2.dat" && \
    curl -sf -H "Range: bytes=0-127" -o /app/.bb-crs/bn254_g1.dat "https://crs.aztec-cdn.foundation/g1.dat" && \
    curl -sf -o /app/.bb-crs/grumpkin_g1_v2.flat.dat "https://crs.aztec-cdn.foundation/grumpkin_g1_v2.dat" && \
    printf '%s  %s\n' \
        "${CRS_BN254_G2_SHA256}" /app/.bb-crs/bn254_g2.dat \
        "${CRS_BN254_G1_SLICE_SHA256}" /app/.bb-crs/bn254_g1.dat \
        "${CRS_GRUMPKIN_G1_SHA256}" /app/.bb-crs/grumpkin_g1_v2.flat.dat \
        | sha256sum -c - && \
    apt-get purge -y curl && apt-get autoremove -y && rm -f /var/cache/ldconfig/aux-cache
ENV CRS_PATH=/app/.bb-crs

# Bring in the pruned dep tree + compiled JS from the builder. `node_modules` here is the
# output of `yarn workspaces focus --production` in the builder, so it contains only the
# runtime closure of @oxide/oxide-lib + @oxide/tee-enclave. The two workspace dirs are then
# copied alongside so the workspace symlinks inside `node_modules/@oxide/*` resolve at runtime.
# No yarn, no skeleton — just what Node needs.
COPY --from=builder /repo/yarn-project/node_modules /app/yarn-project/node_modules
COPY --from=builder /repo/yarn-project/oxide-lib/package.json /app/yarn-project/oxide-lib/package.json
COPY --from=builder /repo/yarn-project/oxide-lib/dest /app/yarn-project/oxide-lib/dest
COPY --from=builder /repo/yarn-project/tee-enclave/package.json /app/yarn-project/tee-enclave/package.json
COPY --from=builder /repo/yarn-project/tee-enclave/dest /app/yarn-project/tee-enclave/dest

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

# Smoke-test libsecp256k1's native binding against the exact filesystem the enclave will
# boot with. Catches three failure modes: (1) `secp256k1`'s install script ends with
# `|| exit 0`, so a failed prebuild fetch + failed local compile would silently pass
RUN cd /app/yarn-project && \
    node -e "require('secp256k1/bindings.js').publicKeyCreate(Buffer.alloc(32, 1), false); console.log('libsecp256k1 native binding OK')"

ENV HARDWARE_CONCURRENCY=1
ENV OXIDE_TEE_LISTEN_PORT=5001
ENV OXIDE_TEE_VSOCK_LISTEN_PORT=5000

# Bridge context — REQUIRED. Baked into the EIF at build time so it ends up inside PCR0;
# the enclave reads these at boot to construct the BridgeContext it generates keys against.
# Each bridge gets its own EIF (its own PCR0); rebuilds to switch bridges are required.
# Names match scripts/.env so a single .env can drive both the enclave and the operator.
# The protocol-wide constant secret is hardcoded in @oxide/oxide-lib/types.ts (not a build arg).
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
