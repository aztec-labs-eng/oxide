# @oxide/scripts

End-to-end demo scripts for the Oxide PoC against a deployed env (examples use `dev`: Aztec testnet + Sepolia).
They walk the full lifecycle: **deploy → deposit → transfer → withdraw**.

Every L2 tx is paid by its sender from that account's own fee-juice balance, bridged from L1; every L1 tx pays from `L1_PRIVATE_KEY`, which must therefore also hold the L1 fee asset (on Sepolia, the mintable $AZTEC at `0x762C132040fdA6183066Fa3B14d985ee55aA3C18`). Top an account back up with `ops:fund-l2-account`.

## Prerequisites

- A built workspace (`bootstrap.sh` at the repo root)
- AWS credentials for the target env (SSO profile) — the deploy reads/writes `/oxide/<deployment-env>/…` SSM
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

## 1. Deploy the portal

Portal deployment lives in the `deploy/` orchestrator at the repo root. It deploys the
per-version tuple — the refund verifiers + `OxidePortal` on L1 (forge), then
`OxideTokenContract` on L2 wired to the portal — stands up the enclave fleet, registers it,
and writes every address to version-scoped SSM (`/oxide/<deployment-env>/versions/<version>/*`):

```bash
deploy/deploy seed --deployment-env dev --version v4 --aztec-node-url https://<node>/ \
  --fpc-beneficiary 0x<bytes32 L2 address the FPCFunder deposits fee juice to>
deploy/deploy --deployment-env dev --version v4
```

The demo ops below read the tuple from `.env`. Copy the deployed
`TOKEN_ADDRESS` / `FROZEN_NOTES_REFUND_VERIFIER_ADDRESS` /
`FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS` / `PORTAL_ADDRESS` / `L2_TOKEN_ADDRESS` /
`TEE_ENCLAVE_HTTP_URL` into `.env` (the values are in SSM after a deploy; the
deployment-env manifest `<deployment-env>.v4.json` publishes the same tuple).

## 2. Create L2 accounts

Schnorr accounts, deployed with a sponsored fee: the canonical SponsoredFPC pays, so no L1 key and no
fee-juice bridge is needed. All ops txs pay through it too. Aliases are persisted under
`yarn-project/.accounts/<alias>.json` (gitignored) so subsequent commands can reuse them.
`ops:fund-l2-account --alias <alias>` still bridges native fee juice to an account when you need it.

```bash
yarn workspace @oxide/scripts deploy:create-l2-account alice
yarn workspace @oxide/scripts deploy:create-l2-account bob
```

## 3. Mint + deposit (L1 → L2)

The stealth-deposit path: register the alias's name, then deposit to it. The registration itself is a
deposit — the script funds a registration SIPA through the one-transaction `RegistrationRouter`, which
sweeps it and writes the record; the deposit remainder bridges to the alias on L2 (claimable with the
printed `DEPOSIT_SALT`). The deposit then resolves the name to a fresh SIPA via CCIP-read, mints TST on
Sepolia and transfers it there, and waits for a relayer to sweep it into the portal (the `Sweep` event
carries the L1→L2 inbox leaf).

```bash
yarn workspace @oxide/scripts ops:register-name --deployment-env dev --version v5 --alias alice
# → prints the registered name, e.g. alice.oxidedev.eth
yarn workspace @oxide/scripts ops:mint-and-deposit alice.oxidedev.eth 1000
yarn workspace @oxide/scripts ops:balance-of alice
# → alice (0x…): 1000  (after the swept deposit's L1→L2 message lands — testnet: minutes)
```

## 4. Private transfer (L2 → L2)

```bash
yarn workspace @oxide/scripts ops:transfer alice bob 250
yarn workspace @oxide/scripts ops:balance-of alice
yarn workspace @oxide/scripts ops:balance-of bob
```

## 5. Withdraw (L2 → L1)

A withdraw is two scripts because we have to wait for the burn epoch to be proven on
L1 (testnet: minutes to hours). Step 1 burns notes on L2 and prints a base64 resume
blob; step 2 consumes the blob, waits for proven, and submits `portal.withdraw`.

```bash
# Burn 100 from bob, sending the L1 funds to <l1-recipient>. Tips (processor, prover; base units) are
# required: below the subsidy contracts' fixedProfit floors the withdrawal gets no subsidy and the relayer
# skips it — finalize it yourself or tip at least the floors.
yarn workspace @oxide/scripts ops:withdraw-initiate bob <l1-recipient> 100 0 0
# → prints `ops:withdraw-finalize bob <blob>`

# Once the burn epoch is proven (the script polls; you can leave it running):
yarn workspace @oxide/scripts ops:withdraw-finalize bob <blob>
```

After finalize, `<l1-recipient>` is up 100 TST on Sepolia.

## Layout

- `src/deploy/` — one-shot setup scripts (L1+L2 deploys, enclave registration, account
  creation, env-key generation).
- `src/ops/` — the lifecycle ops above (`deposit-only`, `mint-and-deposit`, `transfer`,
  `balance-of`, `withdraw-initiate`, `withdraw-finalize`, `fund-l2-account`).
