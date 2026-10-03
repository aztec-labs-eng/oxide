# Oxide relayer image

The `@oxide/oxide-relayer` workspace builds the long-running L1 operation relayer. Its default mode is `l1-operations`. It reads one deployment's bridge, operations, and fleet receipts, discovers that deployment's L2 Broadcaster operations, and keeps a SQLite database for its Portal. Submission uses a separate funded L1 signer. `DISABLE_EXECUTION=true` keeps discovery active without screening, simulating, or signing L1 transactions. `DISABLE_SUBMISSION=true` runs fisherman checks and records fake sends as executed.

## Build

Use Node 24, Aztec 5.2.0, Docker Buildx, and the Foundry toolchain. From the repository root:

```sh
tools/deploy/bash/relayer/prepare-relayer-image.sh
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load \
  -f yarn-project/oxide-relayer/Dockerfile -t oxide-relayer:local .
```

The preparation command builds production L1 ABI modules and the L2 and refund artifacts used by the image. The Dockerfile installs the locked Yarn workspace, builds the relayer dependency chain, and keeps production dependencies. Publish an immutable image digest for a persistent deployment.

## Runtime inputs

Set `OXIDE_BRIDGE_RECEIPT`, `OXIDE_CHANNEL_RECEIPT`, `OXIDE_FLEET_RECEIPT`, `READ_L1_RPC_URL`, and `AZTEC_NODE_URL`. Each receipt variable names a local JSON file. The bridge receipt supplies the Portal, L2 token, rollup version, plain withdrawal executor, subsidies, and FPC funder. The channel receipt supplies the Broadcaster and OperationExecutor, and the fleet receipt supplies the TEE router URL. The relayer rejects a channel receipt from another environment or chain and a fleet receipt published for another bridge. A channel names no bridge, so bridges on one chain can share it.

`OXIDE_DEPLOYMENT_ENV_MANIFEST_URL` is optional. When it names a schema v4 manifest and `l1-operations` runs, the relayer also watches the manifest's other `l1-operation` deployments on the bridge receipt's rollup version, and it rereads the manifest every five minutes for new ones. The manifest need not list the receipt deployment; an entry for its Portal is ignored. The state path must then contain `{portal}`. If the manifest cannot be read at startup, the relayer logs a warning, serves its receipt deployment, and retries on the next refresh. Set `OXIDE_RELAYER_MODES=l1-operations` for the broadcast path. The CLI accepts equivalent `run` options; use `docker run --rm oxide-relayer:local run --help` to inspect them.

Mount durable storage at `/data` for the default `oxide-relayer-{portal}.sqlite3` files. Supply either a keystore and password file under the mount or an L1 private key through the configured secret environment. Fund the L1 signer with ETH. The read RPC must support `eth_simulateV1`; the Aztec node and TEE endpoint must be reachable. The configured Chainlink feed and sanctions-list endpoint must be reachable.

By default, the relayer accepts only the Portal's 18-decimal USD underlying as an L1-operation payout token. `OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS` (or `--l1-operations-payout-tokens`) replaces that default with a comma-separated list of accepted 18-decimal USD tokens. The watched deposit tokens do not change with this option: they are DAI, USDC, and USDT on mainnet and the Portal underlying on other chains.

Start the relayer with `DISABLE_EXECUTION=true` before clients broadcast operations. Check that its L2 cursor advances and operations enter SQLite, then enable execution and observe one transaction through simulation, screening, L1 execution, and receipt. Back up the SQLite state and monitor discovery lag, deferred operations, signer ETH, and the sanctions-list refresh. The L2 transaction payload is available only for a short window; an operation broadcast before discovery cannot be recovered after its payload is pruned.
