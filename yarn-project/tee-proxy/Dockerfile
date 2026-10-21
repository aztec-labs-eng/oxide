# Build context is the repository root. The proxy has no runtime npm dependencies.
FROM node:24-slim@sha256:8cabefbd444809cf0e319b5831c65da1ea202200ca552a5e75fd7938a6f86658 AS builder
WORKDIR /repo/yarn-project/tee-proxy
COPY yarn-project/tee-proxy/package.json yarn-project/tee-proxy/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY yarn-project/tsconfig.base.json ../tsconfig.base.json
COPY yarn-project/tee-proxy/tsconfig.json ./tsconfig.json
COPY yarn-project/tee-proxy/src ./src
RUN npm run build

FROM node:24-slim@sha256:8cabefbd444809cf0e319b5831c65da1ea202200ca552a5e75fd7938a6f86658
WORKDIR /app
COPY --from=builder /repo/yarn-project/tee-proxy/package.json ./package.json
COPY --from=builder /repo/yarn-project/tee-proxy/dest ./dest
EXPOSE 8080
CMD ["node", "/app/dest/proxy.js"]
