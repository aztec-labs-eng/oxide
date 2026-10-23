FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS builder
WORKDIR /repo

RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates cmake autoconf automake libtool unzip curl && rm -rf /var/lib/apt/lists/*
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
COPY yarn-project/l1-observer /repo/yarn-project/l1-observer

RUN cd yarn-project && yarn install --immutable && yarn workspace @oxide/telemetry build && yarn workspace @oxide/oxide-lib-tee build && yarn workspace @oxide/oxide-lib build && yarn workspace @oxide/l1-contracts build:release && yarn workspace @oxide/l1-observer build && yarn workspaces focus @oxide/l1-observer --production

RUN mkdir -p /ric && cd /ric && npm install --no-save aws-lambda-ric@3

FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS runtime
WORKDIR /repo/yarn-project

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    NODE_ENV=production \
    LAMBDA_TASK_ROOT=/repo/yarn-project

COPY --from=builder /repo/yarn-project /repo/yarn-project
COPY --from=builder /ric/node_modules /ric/node_modules

ENTRYPOINT ["node", "/ric/node_modules/aws-lambda-ric/bin/index.mjs"]
CMD ["l1-observer/dest/handler.handler"]
