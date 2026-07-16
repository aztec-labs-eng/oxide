# Oxide v4 mainnet deployment runbook

## 0. One-time machine setup

Install aztec toolchain (`curl -fsSL https://install.aztec.network | VERSION=4.3.0 bash`).

Clone the repo and build:

`git clone https://github.com/aztec-labs-eng/oxide.git`
`cd oxide && git fetch origin v4 && git checkout v4`
`./bootstrap.sh`

## 1. Account bootstrap (admin creds)

Get a hold of the production `account_id` and replace the `REPLACE_WITH_PROD_ACCOUNT_ID` placeholder in `infra/bootstrap/envs/prod.tfvars` with the prod account's 12-digit id.

In `infra/bootstrap/backend.s3.tf.disabled`, set `bucket = "oxide-infra-tfstate-<account_id>"` and `key = "oxide-infra/prod/terraform.tfstate"`.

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

Fill: deployer EOA key, mainnet RPC URL (with API key), Etherscan key. Leave the Pimlico/paymaster/bundler prompts blank.

### Fund the resolver-record-owner EOA

Send it 0.01 ETH from the deployer (covers its 3 txs; the address is in the `seed_env_keys` output above):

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

Verify both addresses independently first (Liquity BOLD on etherscan; the ETH/USD aggregator on data.chain.link).

## 4. Env-level deploy + version seed

```bash
deploy/deploy-env --env prod
```

Runs `01-contracts`, `03-resolver-signup`, `04-services`, `05-publish`; `02-ens` logs "skipped (env profile: prod)".

```bash
deploy/deploy seed --env prod --version v4 \
  --aztec-node-url https://aztec-mainnet.drpc.org \
  --rollup-version 2934756905 \
```

## 5. The version deploy

Precondition: the deployer EOA holds ≥ 2 × 1e20 base units of the L1 fee asset (fee-juice bridges for the operator + resolver L2 accounts).

```bash
deploy/deploy --env prod --version v4 --pricing-config deploy/pricing/prod.json --plan   # build + forge fork-simulation of the L1 tuple, zero txs
deploy/deploy --env prod --version v4 --pricing-config deploy/pricing/prod.json          # the real thing
```

Runs every internal step in order (build → 01-l1 → 02-l2 → 03-enclave → 04-register → 05-registry → 07-resolver-cutover → 09-smoke; `06-relayer` / `08-fund-subsidies` skipped on prod). At the keyboard: `01-l1` prompts you to type `v4` to confirm broadcasting to chain 1, and `04-register` ends by renouncing portal ownership. `03-enclave` is slow (EC2 + EIF build); `09-smoke` printing "All checks passed" means done.

### Verify the resolver gateway

```bash
curl -s "$(aws ssm get-parameter --name /oxide/prod/shared/resolver-service-url --query Parameter.Value --output text)/health"
```

A 504 after ~30 s means the service (or host) is down.


