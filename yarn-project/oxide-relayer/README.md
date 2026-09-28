# Oxide relayer image

The `@oxide/oxide-relayer` workspace builds the long-running L1 operation relayer. Its default mode is `l1-operations`. It reads a schema v4 deployment environment manifest, pins the requested Portal, discovers L2 Broadcaster operations, and keeps a SQLite database for each Portal. Submission uses a separate funded L1 signer. `DISABLE_SUBMISSION=true` keeps discovery active without signing L1 transactions.

## Build

Use Node 24, Aztec 5.2.0, Docker Buildx, and the Foundry toolchain. From the repository root:

```sh
tools/deploy/bash/relayer/prepare-relayer-image.sh
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load \
  -f yarn-project/oxide-relayer/Dockerfile -t oxide-relayer:local .
```

The preparation command builds production L1 ABI modules and the L2 and refund artifacts used by the image. The Dockerfile installs the locked Yarn workspace, builds the relayer dependency chain, and keeps production dependencies. Publish an immutable image digest for a persistent deployment.

## Runtime inputs

Set `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL`, `OXIDE_PORTAL`, `READ_L1_RPC_URL`, and `AZTEC_NODE_URL`. The manifest entry must identify the Portal, L2 token, rollup version, Broadcaster, OperationExecutor, withdrawal executors and subsidies, FPC funder, and TEE enclave URL. Set `OXIDE_RELAYER_MODES=l1-operations` for the broadcast path. The CLI accepts equivalent `run` options; use `docker run --rm oxide-relayer:local run --help` to inspect them.

Mount durable storage at `/data` for the default `oxide-relayer-{portal}.sqlite3` files. Supply either a keystore and password file under the mount or an L1 private key through the configured secret environment. Fund the L1 signer with ETH. The read RPC must support `eth_simulateV1`; the Aztec node and TEE endpoint must be reachable. The payout token must be the Portal's 18-decimal USD underlying, and the configured Chainlink feed and sanctions-list endpoint must be reachable.

Start the relayer with `DISABLE_SUBMISSION=true` before clients broadcast operations. Check that its L2 cursor advances and operations enter SQLite, then enable submission and observe one transaction through simulation, screening, L1 execution, and receipt. Back up the SQLite state and monitor discovery lag, deferred operations, signer ETH, and the sanctions-list refresh. The L2 transaction payload is available only for a short window; an operation broadcast before discovery cannot be recovered after its payload is pruned.
