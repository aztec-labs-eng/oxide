# Oxide v4 mainnet deployment runbook

## 0. One-time machine setup

Install aztec toolchain (`curl -fsSL https://install.aztec.network | VERSION=4.3.0 bash`).

Clone the repo and build:

`git clone https://github.com/aztec-labs-eng/oxide.git`
`cd oxide && git fetch origin v4 && git checkout v4`
`./bootstrap.sh`

## 1. Account bootstrap (admin creds)

Get a hold of the production `account_id` and replace the `REPLACE_WITH_PROD_ACCOUNT_ID` placeholder in `infra/bootstrap/envs/prod.tfvars` with the prod account's 12-digit id.

In `infra/bootstrap/backend.s3.tf.disabled`, set `bucket = "oxide-infra-tfstate-<account_id>"` and `key = "oxide-infra/prod/terraform.tfstate"` — backend config can't read tfvars, and bootstrap.sh refuses to run until the file matches.

### Run the infra bootstrap

```bash
ENV_NAME=prod infra/scripts/bootstrap.sh   # terraform plan + apply; type the confirmation when prompted
```

## 2. Keys and secrets (admin creds)

```bash
# Generate the env signing keys (domain-owner, resolver-record-owner, resolver-circuit; idempotent).
node yarn-project/scripts/dest/deploy/seed_env_keys.js --env prod

# Seed the human-provided secrets (interactive prompts; nothing lands in shell history):
ENV_NAME=prod infra/scripts/seed-secrets.sh
```

For prod, fill only: deployer EOA key, mainnet RPC URL (with API key), Etherscan key (for contract verification) — leave the Pimlico/paymaster/bundler and resolver-L2-account prompts blank (prod deploys no ERC-4337 stack and runs no first-party resolver service). The domain-owner / record-owner / circuit keys were already written by `seed_env_keys`.

### Fund the resolver-record-owner EOA

The resolver-record-owner EOA needs ETH for a single tx (`resolverSignup` in step 4). Send it 0.01 ETH from the deployer — the record-owner address is in the `seed_env_keys` output above:

```bash
cast send <resolver-record-owner-address> --value 0.01ether \
  --private-key "$(aws secretsmanager get-secret-value --secret-id oxide/prod/portal-deployer-key --query SecretString --output text)" \
  --rpc-url "$(aws secretsmanager get-secret-value --secret-id oxide/prod/l1-rpc-url --query SecretString --output text)"
```

## 3. Shared L1 — CertManager + NitroValidator

```bash
ENV_NAME=prod infra/scripts/shared-l1.sh \
  --token-address 0x6440f144b7e50D6a8439336510312d2F54beB01D --price-feed 0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419 --plan   # fork simulation, no txs
ENV_NAME=prod infra/scripts/shared-l1.sh \
  --token-address 0x6440f144b7e50D6a8439336510312d2F54beB01D --price-feed 0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419          # real; type "prod" to confirm
```

Verify both addresses independently first (Liquity BOLD on etherscan; the ETH/USD aggregator on data.chain.link). The script sanity-checks the token (`symbol()`/`decimals()` — expect BOLD/18), deploys nothing for it, and publishes token-address, cert-manager, nitro-validator, price-feed to SSM.

## 4. Env-level deploy + version seed

```bash
deploy/deploy-env --env prod
```

Runs `01-contracts` (verifier + ZKTranscriptLib + Registry + SIPAFactory + DepositFeeStore; paymaster/factory/EntryPoint recorded as zero sentinels), `03-resolver-signup` (creates the resolver record), and `05-publish`. `02-ens` / `04-services` log "skipped (env profile: prod)".

```bash
deploy/deploy seed --env prod --version v4 \
  --aztec-node-url https://aztec-mainnet.drpc.org \
  --rollup-version 2934756905 \
```

## 5. The version deploy

```bash
deploy/deploy --env prod --version v4 --pricing-config deploy/pricing/prod.json --plan   # build + forge fork-simulation of the L1 tuple, zero txs
deploy/deploy --env prod --version v4 --pricing-config deploy/pricing/prod.json          # the real thing
```

Those two commands are the whole deploy — one `deploy/deploy` runs every internal step automatically, in order (build → 01-l1 → 02-l2 → 03-enclave → 04-register → 05-registry → 08-smoke; `06-relayer` / `07-resolver-cutover` skipped on prod). Only two need you at the keyboard: `01-l1` prompts you to type `v4` to confirm broadcasting to chain 1, and `04-register` ends by renouncing portal ownership. `03-enclave` is slow (EC2 + EIF build); `08-smoke` printing "All checks passed" means done.


