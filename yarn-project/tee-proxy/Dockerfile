# Build context is the repository root. The proxy has no runtime npm dependencies.
FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS builder
WORKDIR /repo/yarn-project/tee-proxy
COPY yarn-project/tee-proxy/package.json yarn-project/tee-proxy/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY yarn-project/tsconfig.base.json ../tsconfig.base.json
COPY yarn-project/tee-proxy/tsconfig.json ./tsconfig.json
COPY yarn-project/tee-proxy/src ./src
RUN npm run build

FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205
WORKDIR /app
COPY --from=builder /repo/yarn-project/tee-proxy/package.json ./package.json
COPY --from=builder /repo/yarn-project/tee-proxy/dest ./dest
EXPOSE 8080
CMD ["node", "/app/dest/proxy.js"]
