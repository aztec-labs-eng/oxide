# Build context = repo root. The per-version registrar Lambda image: the @oxide/tee-registrar
# handler over @oxide/deploy-lib, plus aws-lambda-ric as the container entrypoint so a plain
# node:24 base can serve the Lambda runtime API.

# ---------- Stage 1: builder ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS builder
WORKDIR /repo

# Toolchain for native deps (transitive @aztec bindings) and aws-lambda-ric's runtime client.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates cmake autoconf automake libtool unzip curl \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare yarn@4.5.2 --activate

# Yarn workspace skeleton — every workspace's package.json must be visible so
# `yarn install --immutable` agrees with the lockfile.
COPY yarn-project/package.json yarn-project/yarn.lock yarn-project/.yarnrc.yml yarn-project/tsconfig.base.json /repo/yarn-project/
COPY yarn-project/account-service/package.json /repo/yarn-project/account-service/package.json
COPY yarn-project/atlatl-js/package.json /repo/yarn-project/atlatl-js/package.json
COPY yarn-project/atlatl-oxide/package.json /repo/yarn-project/atlatl-oxide/package.json
COPY yarn-project/end-to-end/package.json /repo/yarn-project/end-to-end/package.json
COPY yarn-project/oxide-relayer/package.json /repo/yarn-project/oxide-relayer/package.json
COPY yarn-project/telemetry/package.json /repo/yarn-project/telemetry/package.json
COPY yarn-project/resolver-lib/package.json /repo/yarn-project/resolver-lib/package.json
COPY yarn-project/resolver-proof/package.json /repo/yarn-project/resolver-proof/package.json
COPY yarn-project/resolver-service/package.json /repo/yarn-project/resolver-service/package.json
COPY yarn-project/scripts/package.json /repo/yarn-project/scripts/package.json
COPY yarn-project/snapshot-service/package.json /repo/yarn-project/snapshot-service/package.json
COPY yarn-project/tee-enclave/package.json /repo/yarn-project/tee-enclave/package.json
COPY yarn-project/tee-proxy/package.json /repo/yarn-project/tee-proxy/package.json
COPY yarn-project/tee-router/package.json /repo/yarn-project/tee-router/package.json
COPY yarn-project/watcher-lib/package.json /repo/yarn-project/watcher-lib/package.json

# Full source for the registrar's build graph.
COPY yarn-project/telemetry /repo/yarn-project/telemetry
COPY yarn-project/oxide-lib /repo/yarn-project/oxide-lib
COPY yarn-project/l1-contracts /repo/yarn-project/l1-contracts
COPY yarn-project/refund-proof /repo/yarn-project/refund-proof
COPY yarn-project/noir-contracts.js /repo/yarn-project/noir-contracts.js
COPY yarn-project/oxide-client /repo/yarn-project/oxide-client
COPY yarn-project/deploy-lib /repo/yarn-project/deploy-lib
COPY yarn-project/tee-registrar /repo/yarn-project/tee-registrar

# refund-proof imports these compiled circuit JSONs at build time; deploy-lib's setup loads the
# L2 token artifact at runtime.
COPY noir-projects/frozen_notes_refund/target/frozen_notes_refund.json /repo/noir-projects/frozen_notes_refund/target/frozen_notes_refund.json
COPY noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json /repo/noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json
COPY noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json /repo/noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json
COPY noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json /repo/noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json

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
    yarn workspace @oxide/deploy-lib build && \
    yarn workspace @oxide/tee-registrar build && \
    yarn workspaces focus @oxide/tee-registrar --production

# Runtime interface client, kept outside the workspace so the lockfile stays untouched.
RUN mkdir -p /ric && cd /ric && npm install --no-save aws-lambda-ric@3

# ---------- Stage 2: runtime ----------
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS runtime
WORKDIR /repo/yarn-project

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    NODE_ENV=production \
    LAMBDA_TASK_ROOT=/repo/yarn-project

COPY --from=builder /repo/yarn-project /repo/yarn-project
COPY --from=builder /repo/noir-projects /repo/noir-projects
COPY --from=builder /ric/node_modules /ric/node_modules

# Function config (OXIDE_ENV, OXIDE_VERSION, OXIDE_CLOUDMAP_SERVICE_ID, TEE_ATTESTATION_DIR, HOME,
# CRS_PATH) is set at CreateFunction time; only /tmp is writable at runtime.
ENTRYPOINT ["node", "/ric/node_modules/aws-lambda-ric/bin/index.mjs"]
CMD ["tee-registrar/dest/registrar_handler.handler"]
