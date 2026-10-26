# Build context = repo root. Run deployer/bash/relayer/prepare-relayer-image.sh first: it builds the Noir artifacts
# that refund-proof and noir-contracts.js need.
# trixie: the native module of @aztec-foundation/bb.js needs a newer libstdc++ than bookworm ships.
FROM node:24-trixie-slim@sha256:366fdef91728b1b7fa18c84fba63b6e79ed77b7e10cc206878e9705da4d7b169 AS builder
WORKDIR /repo

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-setuptools make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare yarn@4.5.2 --activate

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

COPY yarn-project/telemetry /repo/yarn-project/telemetry
COPY yarn-project/oxide-lib-tee /repo/yarn-project/oxide-lib-tee
COPY yarn-project/oxide-lib /repo/yarn-project/oxide-lib
COPY yarn-project/l1-contracts /repo/yarn-project/l1-contracts
COPY yarn-project/refund-proof /repo/yarn-project/refund-proof
COPY yarn-project/noir-contracts.js /repo/yarn-project/noir-contracts.js
COPY yarn-project/oxide-client /repo/yarn-project/oxide-client
COPY yarn-project/deploy-lib /repo/yarn-project/deploy-lib
COPY yarn-project/probes /repo/yarn-project/probes

COPY noir-projects/frozen_notes_refund/target/frozen_notes_refund.json /repo/noir-projects/frozen_notes_refund/target/frozen_notes_refund.json
COPY noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json /repo/noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json
COPY noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json /repo/noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json

RUN cd yarn-project && \
    yarn install --immutable && \
    yarn workspace @oxide/telemetry build && \
    yarn workspace @oxide/oxide-lib-tee build && \
    yarn workspace @oxide/oxide-lib build && \
    yarn workspace @oxide/l1-contracts build:release && \
    yarn workspace @oxide/refund-proof build && \
    (cd noir-contracts.js && ../node_modules/.bin/tsc -p tsconfig.json) && \
    yarn workspace @oxide/oxide-client build && \
    yarn workspace @oxide/deploy-lib build && \
    yarn workspace @oxide/probes build && \
    yarn workspaces focus @oxide/probes --production

FROM node:24-trixie-slim@sha256:366fdef91728b1b7fa18c84fba63b6e79ed77b7e10cc206878e9705da4d7b169 AS runtime
WORKDIR /repo/yarn-project

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    NODE_ENV=production

COPY --from=builder /repo/yarn-project /repo/yarn-project

# refund-proof imports the circuit JSON at runtime from /repo/noir-projects/<circuit>/target.
COPY --from=builder /repo/noir-projects/frozen_notes_refund/target/frozen_notes_refund.json /repo/noir-projects/frozen_notes_refund/target/frozen_notes_refund.json
COPY --from=builder /repo/noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json /repo/noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json
COPY --from=builder /repo/noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json /repo/noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json

ENTRYPOINT ["node", "probes/dest/main.js"]
