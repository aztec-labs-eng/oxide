# Build context is the repository root. The proxy has no runtime npm dependencies.
FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e AS builder
WORKDIR /repo/yarn-project/tee-proxy
COPY yarn-project/tee-proxy/package.json yarn-project/tee-proxy/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY yarn-project/tsconfig.base.json ../tsconfig.base.json
COPY yarn-project/tee-proxy/tsconfig.json ./tsconfig.json
COPY yarn-project/tee-proxy/src ./src
RUN npm run build

FROM node:24-slim@sha256:24dc26ef1e3c3690f27ebc4136c9c186c3133b25563ae4d7f0692e4d1fe5db0e
WORKDIR /app
COPY --from=builder /repo/yarn-project/tee-proxy/package.json ./package.json
COPY --from=builder /repo/yarn-project/tee-proxy/dest ./dest
EXPOSE 8080
CMD ["node", "/app/dest/proxy.js"]
