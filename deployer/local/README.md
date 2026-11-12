# Local Oxide deployment

Run Oxide against a local mainnet fork and a fresh Aztec rollup. The launcher uses the Etherplan projects, SDK deployment helpers, contract artifacts, and a selected local seed folder. It does not use AWS deployment records.

## Requirements

- Node.js 24 and the Aztec 6.0.0 toolchain from `aztec-toolchain.sh`.
- Foundry 1.7.1 for the deployer's account-factory pin check, and the root Yarn dependencies for Etherplan.
- Docker Desktop on macOS or a local Docker Engine on Linux, with Docker Compose v2 and `host-gateway` support. Native Linux needs a private IPv4 Docker bridge assigned to the same machine.
- A mainnet archive RPC in the environment variable named by `OXIDE_LOCAL_FORK_RPC_ENV`.
- A bootstrapped checkout: run `./bootstrap.sh`. On macOS, install GNU tar with `brew install gnu-tar` if necessary.

## Local inputs

Copy a complete seed set and the runtime template once, when the destinations do not exist:

```sh
mkdir -p environments/deployments/seeds/local
cp -R environments/deployments/seeds/v6-prod environments/deployments/seeds/local/default
cp yarn-project/end-to-end/src/local_deployment/.env.example yarn-project/end-to-end/src/local_deployment/.env.local
```

Local seed copies and .env.local are ignored by Git and excluded from Docker build contexts. Set `OXIDE_LOCAL_SEEDS_DIR` in .env.local to choose another folder beneath environments/deployments/seeds/local/. Keep production seeds unchanged.

The forwarding table selects bridges. Each row key matches one bridge file: `dai` matches `dai.json`, `brg-dai.json`, or `brg-dai-*.json`. Every bridge file needs a row. Keep exactly one name-core seed and one forwarding-table seed. Every JSON file in `features/` selects a feature; remove its local seed to omit it. Features must bind selected bridge keys. The name-core fee token must have a bridge.

The environment file contains only fork, runtime, and funding settings. Its comments describe the fields and units. The default RPC variable is MAINNET_RPC. Owner and core subsidy balances fund the name-core fee-token bridge. Feature subsidy balances use each subsidy's payout token. Other bridge subsidy balances remain zero. Each L2 account receives the configured fee juice at genesis.

Copied account adoption metadata does not import production identities. The launcher creates fresh local accounts. Copied rollup versions and feature bridge addresses are rebound to the fresh local deployment. Expected external code hashes remain those in the seeds.

Agents can follow [.agents/skills/oxide-local-deployment/SKILL.md](../../.agents/skills/oxide-local-deployment/SKILL.md).

## Commands

From the repository root:

```sh
bash deployer/local/oxide.sh validate
bash deployer/local/oxide.sh up
```

The launcher stays in the foreground. It installs the pinned native Noir witness solver in `.context/local-tools/`, builds the Docker images, pins the fork block, starts Anvil with chain ID 1, starts Aztec and its prover, deploys Oxide, registers the development TEE on L1 and L2, and starts the services. Build output goes to `.context/local-deployment/launcher.log`.

Mock transaction and rollup proofs are the local default. Request real proofs explicitly:

```sh
bash deployer/local/oxide.sh up --enable-proofs
```

Without `--enable-proofs`, startup always uses mock transaction and rollup proofs. Environment settings cannot enable real mode. The previous `--proofs` option and `OXIDE_LOCAL_PROOFS` setting are no longer used.

With `--enable-proofs`, the launcher installs the matching Linux AVM prover in .context/local-tools/ and reuses it on later starts. Set `OXIDE_LOCAL_BB_BINARY` to use another executable. The launcher checks that the executable matches the pinned SDK version and reports AVM support before it starts either chain. There is no published macOS AVM prover for this release. On macOS, omit the flag or supply a matching custom build. Full Linux startup with real proofs has not yet been validated.

Add `--fork-block NUMBER` to override .env.local for one run. Use a recent block: a historical Chainlink round can fail the production price checks. Add `--skip-build` only when the local images contain the source you want to run. `validate` checks inputs without contacting a chain.

The launcher builds service images for the Docker engine's native architecture: Linux x86-64 or ARM64. The pinned base images and native witness installer support both. Startup rejects cached images for another architecture; omit `--skip-build` to rebuild them. inputs.json records the selected Docker platform and RPC listener addresses.

Containers use an explicit `host.docker.internal:host-gateway` mapping on both platforms. Docker Desktop reaches the existing loopback listeners through its host gateway. On native Linux, the launcher also binds Anvil and Aztec RPC to the local Docker bridge gateway. Host clients keep the same localhost URLs. A bridge address that is public, unspecified, or not assigned to this machine is rejected. No RPC listener binds all network interfaces.

Run `node deployer/local/test-network.mjs` after changing host networking. It checks localhost access and both RPC routes from each of the four application services in a separate Compose project. The test uses temporary ports and data, then removes its own containers and volumes.

After changing image definitions or native dependencies, run `node deployer/local/test-images.mjs`. This checks the local runtime image against the Docker engine's architecture, then generates and verifies a resolver proof with its native witness solver and prover. An explicit platform and image names can be supplied to check separately tagged builds: `node deployer/local/test-images.mjs linux/amd64 RUNTIME_IMAGE`.

Run proof checks on a machine with the selected architecture. The pinned x86 prover can fail with SIGILL under emulation on an ARM Mac. A successful cross-build does not establish that the native proof check passed.

## Rebuild after source changes

Build local images without starting or resetting chains:

```sh
bash deployer/local/oxide.sh build
```

The local runtime reuses the resolver build stage before production dependencies are pruned. Native tools and CRS files come from a shared runtime base. The local build produces one service image, oxide-local-runtime:dev, plus its builder and runtime-base intermediates. Image builds update local tags; they do not replace running containers.

After Solidity changes, compile contracts and refresh the TypeScript bindings before building images:

```sh
./l1-contracts/bootstrap.sh build
(cd yarn-project && ./bootstrap.sh build --skip-install)
bash deployer/local/oxide.sh build
```

The Solidity build uses the existing Forge cache. The TypeScript build regenerates ABI and bytecode bindings. These commands do not compile Noir circuits. Use the full bootstrap when circuit inputs or generated verifiers also change. Do not use the production deployer's forced-build helpers for this local rebuild loop.

The operator must choose when to discard chain state. To deploy the changed contracts into a fresh local environment, run `reset`, then `up --skip-build`. Changed bytecode can change CREATE2 addresses and the addresses of dependent contracts. This launcher does not update selected contracts inside an existing deployment. Etherplan can plan reuse and replacement, but updating application references, local manifests, and existing L2 bindings still needs an explicit operator plan.

In another terminal:

```sh
bash deployer/local/oxide.sh status
bash deployer/local/oxide.sh smoke
bash deployer/local/oxide.sh logs
bash deployer/local/oxide.sh down
```

`smoke` registers a test name, resolves it through the gateway, deposits 100 USDC through Curve into the DAI bridge, transfers 10 DAI on L2, and waits for a relayed withdrawal on L1. It writes its result to `smoke.json` in the data directory.

`down` stops services but keeps generated files and database volumes. To remove this local deployment and start a fresh fork:

```sh
bash deployer/local/oxide.sh reset
bash deployer/local/oxide.sh up --skip-build
```

`reset` removes only this launcher's generated directory and Compose volumes. It retains local seed copies and .env.local. A stopped deployment cannot resume against a fresh fork.

## Outputs

Files are under `.context/local-deployment/`:

| File              | Content                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `deployment.json` | Fork block, proof mode, timing, and local addresses.                                             |
| `releases.json`   | Schema 5 deployment manifest with the host TEE URL.                                              |
| `client.env`      | Local RPC URLs, development L1 key, and contract addresses.                                      |
| `accounts.json`   | Two genesis-funded Schnorr L2 accounts, with their development secrets, signing keys, and salts. |
| `inputs.json`     | The runtime settings, selected seed snapshot, and its content hash. |
| `etherplan/`      | Materialized projects, saved plans, state, transaction journals, logs, and per-project timings.  |

Load the client settings with `set -a; source .context/local-deployment/client.env; set +a`. Import the L2 account data into your test client. Ops scripts that require passkey account aliases need their own account setup.

Host endpoints listen on loopback: Anvil on 8545, Aztec on 8080, resolver on 8081, TEE proxy on 8082, and launcher control on 8090. On native Linux, Anvil and Aztec RPC also listen on the private Docker bridge gateway. deployment.json and inputs.json record the listener addresses. Postgres and Redis have no published host ports.

## Production settings and local differences

Etherplan pipelines L1 transactions and distributes independent contract deployments across three development signers. Owner calls keep one signer. Projects run in order because simultaneous project inspections can stall the pinned Anvil fork. Each project's independent deployments still run in parallel. Contract dependencies and ownership checks remain active. The launcher supplies live fork addresses and canonical build artifacts to local copies of the existing projects. SDK helpers still deploy Aztec contracts and portals and configure contracts created inside constructors.

Signer coordination files stay in the local data directory. A reset removes them with the fork, so a new fork cannot use nonce history from the previous run.

If a setting already has its desired value after deployment, Etherplan can require a new pipeline plan. The launcher retains each plan and retries this condition at most twice. Other failures stop startup.

The selected bridge seeds supply metadata, caps, refill rates, fees, subsidy policies, and forwarding rows. A complete v6-prod copy selects DAI, sUSDS, and all seven production feature seeds, including migrations. Features appear in both local manifests with their fresh contract addresses and bound bridge IDs. Token and price-feed code hashes must match the seeds. USDC and USDT deposits take the mainnet Curve route. The resolver has a real proof verifier, separate gateway and watcher, Postgres, and Redis. The relayer keeps its profit checks.

Addresses and Aztec state are fresh. The launcher does not copy production notes, names, users, or L2 history. It deploys the feature seeds present in the selected folder. Migration features retain their source L1 Portals, but the source rollup's private state is absent. Cross-chain feature contracts do not provide a destination chain or external settlement agents. The wallet team's ClaimFPC artifact is outside this repository, so that component is not deployed. FPC beneficiary addresses are derived from the selected bridge seeds. Development accounts receive fee juice at genesis.

The TEE uses the enclave signing and encrypted RPC code in Docker. A test certificate authority replaces Nitro hardware attestation. The local registry accepts that authority. There is no hardware isolation guarantee.

The local rollup has no validator committee. Anvil mines blocks every second. Aztec uses 8-second slots, a 500-millisecond block-building duration, and 4 slots per epoch. The proof submission window is 32 epochs, which retains the previous 1,024-second duration. Startup selects a development rollup verifier and mock proving unless `--enable-proofs` is present. The manifest records the timing and proof mode. inputs.json also records the selected real prover path.

The relayer uses `--local-fork`. Startup checks that the read RPC is local and identifies itself as Anvil. Transactions then use that RPC and public-mempool nonce handling. Normal mainnet runs keep the Flashbots route.

Development token balances come from token holders on the fork. These transfers change only local state. A requested balance needs a configured holder with sufficient transferable tokens. The launcher does not mint mainnet assets or change token storage.
