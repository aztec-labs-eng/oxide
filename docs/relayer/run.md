# Run a relayer

The relayer is one long-running process. It needs an L1 RPC, an Aztec node, a funded L1 key and the public deployment manifest.

Aztec Labs publishes the image to Docker Hub as [`azteclabs/oxide-relayer`](https://hub.docker.com/r/azteclabs/oxide-relayer) with semantic versions. A major version changes flags, environment variables or the state database, or drops a live deployment. A minor version adds a deployment, a protocol version or a feature. Each GitHub release of the relayer lists the manifest entries that it serves.

## Requirements

| | |
| --- | --- |
| L1 RPC | An Ethereum RPC that answers `eth_simulateV1` with validation on. The relayer checks this at startup. |
| Aztec node | A node of the rollup of the portal that you pin. The relayer checks the rollup version at startup. |
| L1 signer | An EOA with ETH for gas. Give each relayer its own key. |
| Storage | A durable directory for the SQLite state, mounted at `/data` |
| Network | The enclave of each served deployment, the Chainlink ETH/USD feed and the sanctions list must be reachable |

## The deployment manifest

The relayer reads `v<major>/<environment>/releases.json`, the list of published deployments. For mainnet this is `https://v6-prod.oxide.zk.money/v6/v6-prod/releases.json`. Each deployment lists its bridges, one for each portal.

`--portal` pins one bridge. Its rollup version selects the L2 that the process serves. The relayer then starts one worker for each bridge on that L2, with its own SQLite file. It reads the list again every five minutes to add workers. If the list or the pinned entry is not available at startup, the relayer waits for it.

## Run with Docker

```bash
docker run -d --name oxide-relayer \
  -v $PWD/relayer-data:/data \
  -e OXIDE_DEPLOYMENT_ENV_MANIFEST_URL=https://v6-prod.oxide.zk.money/v6/v6-prod/releases.json \
  -e OXIDE_PORTAL=0x<portal-from-the-manifest> \
  -e READ_L1_RPC_URL=https://<ethereum-rpc> \
  -e AZTEC_NODE_URL=https://<aztec-node> \
  -e OXIDE_RELAYER_SIGNER=keystore \
  -e OXIDE_RELAYER_KEYSTORE=/data/relayer.json \
  -e OXIDE_RELAYER_KEYSTORE_PASSWORD_FILE=/data/keystore-password \
  azteclabs/oxide-relayer:<version> run
```

To try it without sending transactions, set `DISABLE_SUBMISSION=true`. The relayer then runs every check and records each send as done, but signs and broadcasts nothing.

`docker run --rm azteclabs/oxide-relayer:<version> run --help` lists every option.

## Options

Each flag also has the environment variable shown.

| Flag and env var | Default | Description |
| --- | --- | --- |
| `--deployment-env-manifest <url>`<br>`OXIDE_DEPLOYMENT_ENV_MANIFEST_URL` | | The deployment list. An `https://` URL, a `file://` URL or a path. |
| `--portal <address>`<br>`OXIDE_PORTAL` | | The bridge to pin |
| `--exclude-portals <addresses>`<br>`OXIDE_RELAYER_EXCLUDE_PORTALS` | | Bridges that get no worker |
| `--read-l1-rpc <url>`<br>`READ_L1_RPC_URL` | | L1 RPC for reads and simulations |
| `--aztec-node <url>`<br>`AZTEC_NODE_URL` | | Aztec node |
| `--modes <list>`<br>`OXIDE_RELAYER_MODES` | `l1-operations` | Comma-separated: `l1-operations`, `fpc-funding`, `epoch-proofs` |
| `--signer <env\|keystore>`<br>`OXIDE_RELAYER_SIGNER` | | Signer backend |
| `--private-key-env <name>`<br>`OXIDE_RELAYER_PRIVATE_KEY_ENV` | `L1_PRIVATE_KEY` | Variable that holds the raw key for `env`. Use it for development only. |
| `--keystore <path>`<br>`OXIDE_RELAYER_KEYSTORE` | | JSON keystore for `keystore` |
| `--keystore-password-file <path>`<br>`OXIDE_RELAYER_KEYSTORE_PASSWORD_FILE` | | File with the keystore password |
| `--state <path>`<br>`OXIDE_RELAYER_STATE_PATH` | `/data/oxide-relayer-{portal}.sqlite3` | SQLite state. `{portal}` expands to each worker's portal. |
| `--disable-submission`<br>`DISABLE_SUBMISSION` | `false` | Run all checks and skip each send |
| `--l1-operations-payout-tokens <addresses>`<br>`OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS` | | Tokens that you accept as payout. Bridges whose token is not listed get no worker. |
| `--l1-max-fee-per-gas-gwei <gwei>`<br>`OXIDE_RELAYER_L1_MAX_FEE_PER_GAS_GWEI` | | Defer a transaction whose fee ceiling is above this cap |
| `--allow-unprofitable`<br>`OXIDE_RELAYER_ALLOW_UNPROFITABLE` | `false` | Send each operation that simulates without a revert, whatever it pays |
| `--sdn-url <url>`<br>`OXIDE_RELAYER_SDN_URL` | OFAC SDN list | Sanctions list for screening |

`--predicate-api-key`, `--predicate-verification-hash` and `--predicate-chain` add screening through [Predicate](https://predicate.io).

## Payout

The relayer pays gas in ETH and gets paid in the operation's `payoutToken`. It converts with the Chainlink ETH/USD price and the token's USD value. On mainnet it prices only a fixed list of tokens and does not relay an operation that pays in any other token. It sends an operation only when the simulated payout covers the gas at the current base fee plus its priority fee. It caps the priority fee at 0.1 gwei, the most that the subsidies pay for.

## Early proofs

With `--modes epoch-proofs` the relayer runs next to an Aztec prover node and starts partial epoch proofs when the prover tips pay for them. It needs:

- `--prover-node-url` (`OXIDE_RELAYER_PROVER_NODE_URL`), and `OXIDE_RELAYER_PROVER_NODE_API_KEY` if the node's admin API needs a key.
- `PROVER_ID` on the prover node set to the relayer's signer address. The portal pays tips only to the first prover that the rollup records.
- `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` on the prover node set to the pinned bridge's `firstProverProofSubmitter`.

`--early-proof-min-profit`, `--early-proof-min-profit-margin-bps` and `--early-proof-proving-cost-per-checkpoint` set its profit floor. `--prover-payout-tokens` collects tips from more portals on the same rollup.

## Operating

Start the relayer before clients broadcast, and check that its L2 cursor moves. Follow one transaction through discovery, simulation, screening, execution and receipt.

Watch:

- the signer's ETH balance
- discovery lag on L2
- deferred operations
- the refresh of the sanctions list

Back up the SQLite state. A restart resumes from it.
