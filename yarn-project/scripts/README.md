# @oxide/scripts

End-to-end demo scripts for the Oxide PoC against Aztec testnet + Sepolia. They walk
the full lifecycle: **deploy → deposit → transfer → withdraw**.

Every L2 tx pays via the public SponsoredFPC; every L1 tx pays from `L1_PRIVATE_KEY`.

## Prerequisites

- A built workspace (`bootstrap.sh` at the repo root)
- A Sepolia RPC endpoint and a funded Sepolia EOA. `deploy:gen-eth-key` will mint one
  for you; top it up via a faucet (~0.1 ETH is plenty).
- `cp .env.example .env` and fill in as you go. Each step prints the env vars to add
  next.

## 0. One-time setup

```bash
# Generate an L1 key (or reuse one you already have).
yarn workspace @oxide/scripts deploy:gen-eth-key
# → prints L1_PRIVATE_KEY=...
# Copy it into yarn-project/scripts/.env, then fund the address on Sepolia.
```

## 1. Deploy the portal

Portal deployment lives in the `deploy/` orchestrator at the repo root. It deploys the
per-version tuple — the two refund verifiers + `OxidePortal` on L1 (forge), then
`OxideTokenContract` on L2 wired to the portal — and writes every address to
version-scoped SSM (`/oxide/<env>/versions/<version>/*`):

```bash
deploy/deploy seed --version v4 --aztec-node-url https://<node>/ --sponsored-fpc 0x…
deploy/deploy --version v4
```

The demo ops below read the tuple from `.env`. Copy the deployed
`TOKEN_ADDRESS` / `FROZEN_NOTES_REFUND_VERIFIER_ADDRESS` /
`FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS` / `PORTAL_ADDRESS` / `L2_TOKEN_ADDRESS`
into `.env` (the values are in SSM after a deploy).

## 2. Register the TEE enclave

Generates TEE keys (secp256k1), calls `addTee` on the L1 portal, waits for
the L1→L2 message, and consumes it on L2 via `consume_signer_registration`.

```bash
yarn workspace @oxide/scripts deploy:register-enclave
```

Copy the printed `TEE_*` env vars into `.env`. The L1→L2 wait can take several
minutes on testnet — this is normal.

## 3. Create L2 accounts

Schnorr accounts deployed via the sponsored FPC. Aliases are persisted under
`yarn-project/.accounts/<alias>.json` (gitignored) so subsequent commands can reuse them.

```bash
yarn workspace @oxide/scripts deploy:create-l2-account alice
yarn workspace @oxide/scripts deploy:create-l2-account bob
```

## 4. Mint + deposit (L1 → L2)

Mints TST on Sepolia, approves the portal, calls `portal.deposit`, waits for the L1→L2
message, and records it as a spendable deposit hint on L2.

```bash
yarn workspace @oxide/scripts ops:mint-and-deposit alice 1000
yarn workspace @oxide/scripts ops:balance-of alice
# → alice (0x…): 1000
```

## 5. Private transfer (L2 → L2)

```bash
yarn workspace @oxide/scripts ops:transfer alice bob 250
yarn workspace @oxide/scripts ops:balance-of alice
yarn workspace @oxide/scripts ops:balance-of bob
```

## 6. Withdraw (L2 → L1)

A withdraw is two scripts because we have to wait for the burn epoch to be proven on
L1 (testnet: minutes to hours). Step 1 burns notes on L2 and prints a base64 resume
blob; step 2 consumes the blob, waits for proven, and submits `portal.withdraw`.

```bash
# Burn 100 from bob, sending the L1 funds to <l1-recipient>. Tips (processor, prover; base units) are
# required: below the subsidy managers' fixedProfit floors the withdrawal gets no subsidy and the relayer
# skips it — finalize it yourself or tip at least the floors.
yarn workspace @oxide/scripts ops:withdraw-initiate bob <l1-recipient> 100 0 0
# → prints `ops:withdraw-finalize bob <blob>`

# Once the burn epoch is proven (the script polls; you can leave it running):
yarn workspace @oxide/scripts ops:withdraw-finalize bob <blob>
```

After finalize, `<l1-recipient>` is up 100 TST on Sepolia.

## Layout

- `src/deploy/` — one-shot setup scripts (L1+L2 deploys, enclave registration, account
  creation, env-key generation, sponsored-FPC sanity check).
- `src/ops/` — the four lifecycle ops above (`mint-and-deposit`, `transfer`,
  `balance-of`, `withdraw-initiate`, `withdraw-finalize`).
