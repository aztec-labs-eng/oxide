# Reuse the resolver build before its production dependencies are pruned.
ARG BUILDER_IMAGE=oxide-local-builder:dev
ARG RUNTIME_BASE_IMAGE=oxide-local-runtime-base:dev
FROM ${BUILDER_IMAGE} AS builder
WORKDIR /repo/yarn-project
COPY yarn-project/oxide-relayer /repo/yarn-project/oxide-relayer
COPY yarn-project/snapshot-service /repo/yarn-project/snapshot-service
COPY yarn-project/migration-lib /repo/yarn-project/migration-lib
COPY yarn-project/tee-enclave /repo/yarn-project/tee-enclave
COPY yarn-project/tee-proxy /repo/yarn-project/tee-proxy
COPY yarn-project/deploy-lib /repo/yarn-project/deploy-lib
COPY yarn-project/end-to-end /repo/yarn-project/end-to-end

RUN yarn workspace @oxide/oxide-relayer build && \
    yarn workspace @oxide/snapshot-service build && \
    yarn workspace @oxide/migration-lib build && \
    yarn workspace @oxide/tee-enclave build && \
    yarn workspace @oxide/tee-proxy build && \
    yarn workspace @oxide/deploy-lib build && \
    yarn workspace @oxide/end-to-end build && \
    YARN_ENABLE_NETWORK=0 yarn workspaces focus @oxide/end-to-end --production

FROM ${RUNTIME_BASE_IMAGE} AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /repo/yarn-project /repo/yarn-project
COPY --from=builder /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json /repo/noir-projects/resolver_circuit/pinned/resolver_circuit.json
CMD ["node", "end-to-end/dest/src/local_deployment/mock_tee.js"]
