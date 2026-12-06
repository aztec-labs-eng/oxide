# Run a relayer

The relayer is a single long-running process, `oxide-relayer run`. It needs an L1 RPC, an Aztec node, a funded L1 key and the public deployment record for the Oxide version you want to serve. It has no inbound surface: it only makes outbound calls.

## Requirements

| | |
| --- | --- |
| L1 RPC | An Ethereum JSON-RPC endpoint for the portal's chain. Log queries must work over long ranges. |
| Aztec node | A node URL for the rollup the portal is bound to. |
| L1 signer | An EOA with ETH for gas. Use one key per relayer: two relayers sharing a key race on nonces. |
| Enclave endpoint | Read from the env registry. Needed for withdrawals. |
| Subsidy managers | The `SubsidyManager` (deposits) and `WithdrawalSubsidyManager` (withdrawals) addresses for the version, if you want subsidies. Required unless submission is disabled. |
| Storage | A persistent directory for the SQLite state, mounted at `/data` in Docker. |

## Deployment config: the env registry

The relayer reads public deployment data from the env registry, a JSON document published per environment (`<env>.json`). For the selected `--version` it reads `versions.<version>.current`:

| Field | Used by |
| --- | --- |
| `portal` | Both modes. The Reward Pool is read from the portal's immutable `POOL`, not the registry. |
| `l2Token` | Both modes |
| `rollupVersion` | Both modes |
| `enclaveUrl` | Withdrawals |
| `l2SipaBroadcaster` | Deposits |
| `shared.registry` | Deposits (the SIPA name registry) |

The SQLite state is bound to one deployment. If you switch versions, use a new state path.

## Build the image

Build from a bootstrapped checkout of the [oxide repo](https://github.com/aztec-labs-eng/oxide). The image needs the compiled refund circuits.

```bash
./bootstrap.sh
docker build -f yarn-project/oxide-relayer/Dockerfile -t oxide-relayer .
```

## Run with Docker

Create an encrypted JSON keystore (Ethereum V3 format) for your relayer key, then:

```bash
docker run -d --name oxide-relayer \
  -v $PWD/relayer-data:/data \
  -v $PWD/secrets:/run/secrets:ro \
  oxide-relayer run \
  --env-registry https://<env-registry>/prod.json \
  --version v4 \
  --l1-rpc https://<ethereum-rpc> \
  --aztec-node https://<aztec-node> \
  --signer keystore \
  --keystore /data/relayer.json \
  --keystore-password-file /run/secrets/relayer-keystore-password \
  --deposit-subsidy-manager 0x<subsidy-manager> \
  --withdrawal-subsidy-manager 0x<withdrawal-subsidy-manager> \
  --modes deposits,withdrawals
```

To try it without sending transactions, add `--disable-submission`. The relayer still watches logs, builds work, checks profitability and simulates, but never signs or broadcasts. That's also the safe way to pause a live relayer.

## Run from source

```bash
cd yarn-project
yarn workspace @oxide/oxide-relayer build
L1_PRIVATE_KEY=0x... node oxide-relayer/dest/bin/oxide-relayer.js run \
  --env-registry https://<env-registry>/testnet.json --version v4 \
  --l1-rpc https://<sepolia-rpc> --aztec-node https://<aztec-node> \
  --signer env --state ./relayer.sqlite3 \
  --deposit-subsidy-manager 0x... --withdrawal-subsidy-manager 0x...
```

The `env` signer reads a raw private key from the variable named by `--private-key-env` (default `L1_PRIVATE_KEY`). Use it for development only.

## Options

Every flag can also be set with the environment variable shown.

### Connection

| Flag and env var | Default | Description |
| --- | --- | --- |
| `--env-registry <url>`<br>`OXIDE_ENV_REGISTRY_URL` |  | Env registry document |
| `--version <v>`<br>`OXIDE_VERSION` |  | Oxide version to serve |
| `--l1-rpc <url>`<br>`L1_RPC_URL` |  | L1 RPC |
| `--aztec-node <url>`<br>`AZTEC_NODE_URL` |  | Aztec node |
| `--prover-node-url <url>`<br>`OXIDE_RELAYER_PROVER_NODE_URL` |  | Prover node for early withdrawal proofs. Enables prover-tip collection. |
| `--modes <list>`<br>`OXIDE_RELAYER_MODES` | `deposits,withdrawals` | Which jobs to run |

### Signer and state

| Flag and env var | Default | Description |
| --- | --- | --- |
| `--signer <env\|keystore>`<br>`OXIDE_RELAYER_SIGNER` |  | Signer backend |
| `--private-key-env <name>`<br>`OXIDE_RELAYER_PRIVATE_KEY_ENV` | `L1_PRIVATE_KEY` | Variable holding the key for `env` |
| `--keystore <path>`<br>`OXIDE_RELAYER_KEYSTORE` |  | Keystore for `keystore` |
| `--keystore-password-file <path>`<br>`OXIDE_RELAYER_KEYSTORE_PASSWORD_FILE` |  | Prefer this over `--keystore-password` |
| `--state <path>`<br>`OXIDE_RELAYER_STATE_PATH` | `/data/oxide-relayer.sqlite3` | SQLite state file |

### Rewards and policy

| Flag and env var | Default | Description |
| --- | --- | --- |
| `--deposit-subsidy-manager <addr>`<br>`OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER` |  | Required when deposits submit |
| `--withdrawal-subsidy-manager <addr>`<br>`OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER` |  | Required when withdrawals submit |
| `--reward-receiver <addr>`<br>`OXIDE_RELAYER_REWARD_RECEIVER` | signer | Where sweep rewards go |
| `--prover-reward-recipient <addr>`<br>`OXIDE_RELAYER_PROVER_REWARD_RECIPIENT` | signer | Where prover rewards go |
| `--min-profit <amount>`<br>`OXIDE_RELAYER_MIN_PROFIT` | `0` | Minimum profit per job |
| `--gas-safety-multiplier <n>`<br>`OXIDE_RELAYER_GAS_SAFETY_MULTIPLIER` | `1.2` | Applied to simulated gas |
| `--max-fee-per-gas <wei>`<br>`OXIDE_RELAYER_MAX_FEE_PER_GAS` |  | Ceiling on `maxFeePerGas`. Sweeps above it are deferred. |
| `--allow-unprofitable`<br>`OXIDE_RELAYER_ALLOW_UNPROFITABLE` | `false` | Submit regardless of profit |
| `--disable-submission`<br>`DISABLE_SUBMISSION` | `false` | Watch and simulate only |

### Deposits

| Flag and env var | Default | Description |
| --- | --- | --- |
| `--resolver-scope <all\|allowlist>`<br>`OXIDE_RELAYER_RESOLVER_SCOPE` | `all` | Which resolvers' SIPAs to serve |
| `--resolver-allowlist <list>`<br>`OXIDE_RELAYER_RESOLVER_ALLOWLIST` |  | Required with `allowlist` |
| `--deposit-poll-interval-ms <ms>`<br>`OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS` | `10000` | Poll cadence |
| `--sweep-retry-backoff-ms <ms>`<br>`OXIDE_RELAYER_SWEEP_RETRY_BACKOFF_MS` | `30000` | Backoff for deferred sweeps |
| `--sweep-max-attempts <n>`<br>`OXIDE_RELAYER_SWEEP_MAX_ATTEMPTS` | `5` | Attempts before a sweep is parked |
| `--multicall3 <addr>`<br>`OXIDE_RELAYER_MULTICALL3` | canonical | Multicall3 used for deploy + sweep |

### Sanctions screening (optional)

Setting `--predicate-api-key`, `--predicate-verification-hash` and `--predicate-chain` screens addresses through [Predicate](https://predicate.io) before the relayer processes them. `--predicate-base-url` and `--predicate-timeout-ms` tune the client.

## Operating

**Rollout.** Start with `--disable-submission` and wait for the cursors to catch up. Enable withdrawals first with a low `--max-fee-per-gas`, then deposits.

**Restarts are safe.** Cursors, pending work and every in-flight L1 transaction are persisted. On restart the relayer reloads in-flight transactions and keeps watching them until they settle.

**What to watch:**

- signer ETH balance
- L1 and L2 cursor lag
- age of pending sweeps and withdrawals
- revert and replacement rates
- enclave finalisation failures or invalid signatures
- subsidy manager balances

**Gas pricing.** The relayer's own profitability check prices gas from the node's current gas price times the safety multiplier, and treats one token base unit as worth one wei. That makes it optimistic for tokens worth less per unit than ETH. Set `--max-fee-per-gas` and `--min-profit` conservatively and rely on the subsidy managers, which price gas on-chain through Chainlink, for the real reward floor.
