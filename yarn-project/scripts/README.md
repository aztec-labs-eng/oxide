# @oxide/scripts

Demo scripts for the Oxide bridges against a deployed env (examples use `dev`: Aztec testnet + Sepolia).
They cover the bridge operations: **deposit, transfer, withdraw, freeze and refund**.

Every L2 tx is paid by its sender from that account's own fee-juice balance, bridged from L1; every L1 tx pays from `L1_PRIVATE_KEY`, which must therefore also hold the L1 fee asset (on Sepolia, the mintable $AZTEC at `0x762C132040fdA6183066Fa3B14d985ee55aA3C18`). Top an account back up with `ops:fund-l2-account`.

## Prerequisites

- A built workspace (`bootstrap.sh` at the repo root)
- A Sepolia RPC endpoint and a funded Sepolia EOA for the manual ops. `deploy:gen-eth-key` will mint one
  for you; top it up via a faucet (~0.1 ETH is plenty).
- `cp .env.example .env` and fill in as you go. The ops scripts read their config from `.env`.

## 0. One-time setup

```bash
# Generate an L1 key (or reuse one you already have).
yarn workspace @oxide/scripts deploy:gen-eth-key
# → prints L1_PRIVATE_KEY=...
# Copy it into yarn-project/scripts/.env, then fund the address on Sepolia.
```

## 1. Deploy the bridge

Bridge deployment is the `deployer/` pipeline: the **Deploy Oxide** workflow deploys the bridges and the TEE fleet,
then publishes the bridges file. See
[`deployer/docs/runbook-deploy-oxide.md`](../../deployer/docs/runbook-deploy-oxide.md).

The demo ops below read the tuple from `.env`. Copy the deployed `TOKEN_ADDRESS` / `PORTAL_ADDRESS` /
`L2_TOKEN_ADDRESS` / `TEE_REGISTRY_ADDRESS` / `TEE_ENCLAVE_HTTP_URL` into `.env`.

## 2. Create L2 accounts

Schnorr accounts, deployed with a sponsored fee: the canonical SponsoredFPC pays, so no L1 key and no
fee-juice bridge is needed. All ops txs pay through it too. Aliases are persisted under
`yarn-project/.accounts/<alias>.json` (gitignored) so subsequent commands can reuse them.
`ops:fund-l2-account --alias <alias>` still bridges native fee juice to an account when you need it.

```bash
yarn workspace @oxide/scripts deploy:create-l2-account alice
yarn workspace @oxide/scripts deploy:create-l2-account bob
```

## 3. Deposit (L1 → L2)

`ops:deposit-only` mints TST on Sepolia, deposits it into the Portal for an alias, and writes the deposit to a JSON
file. The script does not store the deposit on L2. The refund ops below read the file.

`ops:store-deposit` stores the deposit on L2, so that the alias can spend it. It waits until the deposit's L1 → L2 message reaches L2, which can take a few minutes. `store_deposit` runs in the PXE and sends no transaction, so it needs no fee. Each script starts with a new PXE, so the script also records the deposit in the alias's file under `yarn-project/.accounts/`. `ops:balance-of`, `ops:transfer` and `ops:withdraw-initiate` store the recorded deposits again before they read or spend the balance, and drop a deposit once it is spent.

```bash
yarn workspace @oxide/scripts ops:deposit-only alice 1000 alice-deposit.json
yarn workspace @oxide/scripts ops:store-deposit alice alice-deposit.json
yarn workspace @oxide/scripts ops:balance-of alice
```

## 4. Private transfer (L2 → L2)

```bash
yarn workspace @oxide/scripts ops:transfer alice bob 250
yarn workspace @oxide/scripts ops:balance-of alice
yarn workspace @oxide/scripts ops:balance-of bob
```

## 5. Withdraw (L2 → L1)

A withdraw is two scripts because we have to wait for the initiation epoch to be proven on
L1 (testnet: minutes to hours). Step 1 initiates the withdrawal on L2: it spends the notes. The recovery data goes to the owner in encrypted
`WithdrawalRecoveryChunk` events, and the script writes the finalization request to a JSON file. Step 2 reconstructs the withdrawal in a fresh PXE from
the owner's events (or reads the finalization request file), waits for proven, and submits `portal.withdraw`.

The initiation tx broadcasts no finalization request, so no relayer or prover finds the withdrawal. Only the owner, or a holder of the request file, can finalize it. Thus the script sets the prover tip to zero.

The Portal pays the withdrawal to an executor contract and then calls it with a user payload and a relayer payload. The bridges do not include executors, so you give the executor address and the payloads in the format of that executor: `--executor <address> --user-payload <hex>`, and `--relayer-payload <hex>` to finalize. The relayer payload is empty if you do not give it.

```bash
# Withdraw 100 from bob through <executor>.
yarn workspace @oxide/scripts ops:withdraw-initiate bob 100 --executor <executor> --user-payload <hex>
# → prints `ops:withdraw-finalize bob <initiation-tx-hash> 0` and `ops:withdraw-finalize --finalization-request <file>`

# Once the initiation epoch is proven (the script polls; you can leave it running):
yarn workspace @oxide/scripts ops:withdraw-finalize bob <initiation-tx-hash> 0 --relayer-payload <hex>
```

## 6. Refunds after a freeze

When the Portal is frozen, `ops:withdraw-frozen-notes`, `ops:refund-frozen-deposits` and `ops:refund-unprocessed-deposit` refund notes and deposits through an executor. They take the same `--executor`, `--user-payload` and `--relayer-payload` flags as the withdrawal.

## Layout

- `src/deploy/` — one-shot setup scripts (account creation, env-key generation).
- `src/ops/` — the ops above (`deposit-only`, `store-deposit`, `transfer`, `balance-of`, `withdraw-initiate`, `withdraw-finalize`,
  `fund-l2-account`, `freeze` and the refunds).
