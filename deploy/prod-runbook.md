# Oxide v5 mainnet deployment runbook

v5 deploys as an additional version onto the live prod environment. Everything version-independent — the AWS account bootstrap, secrets and env signing keys, the shared L1 contracts (CertManager, NitroValidator, the token / price-feed handles), and the env-level services stack (`deploy/deploy-env`) — is already live from the v4 deploy and is not touched here.

## 0. One-time machine setup

Install aztec toolchain (`curl -fsSL https://install.aztec.network | VERSION=5.1.0 bash`), then confirm `aztec --version` reports `5.1.0` (an older install earlier in `PATH` can shadow it).

Clone the repo and build:

`git clone https://github.com/aztec-labs-eng/oxide.git`
`cd oxide && git fetch origin v5_throwaway && git checkout v5_throwaway`
`./bootstrap.sh`

## 1. Version seed

```bash
deploy/deploy seed --env prod --version v5 \
  --aztec-node-url https://v5.mainnet.rpc.aztec-labs.com/b37edd1b155ab285dced26787c618331 \
  --rollup-version 4248422647
```

## 2. Get $AZTEC for Fee Juice

The deployer EOA needs to hold >= 200 $AZTEC for Fee Juice.

Every env works this way, not just prod: the deploy bridges fee juice from L1 to each L2 account it provisions, and each account then pays its own txs. On `dev` and `staging` the fee asset is the mintable Sepolia $AZTEC at `0x762C132040fdA6183066Fa3B14d985ee55aA3C18` — mint a bulk balance to that env's deployer EOA once, by hand. `ops:fund-l2-account` tops an account back up when the `FeeJuiceLow` alarm fires.

## 3. The version deploy (stops before go-live)

```bash
deploy/deploy --env prod --version v5 --pricing-config deploy/pricing/prod.json --plan             # build + forge fork-simulation of the L1 tuple, zero txs
deploy/deploy --env prod --version v5 --pricing-config deploy/pricing/prod.json --to 05-registry   # the real thing
```

Runs build → 01-l1 → 02-l2 → 03-enclave-fleet → 04-register → 05-registry (`06-relayer` / `08-fund-subsidies` are always skipped on prod; `07-resolver-cutover` / `09-smoke` follow in step 3). At the keyboard: `01-l1` prompts you to type `v5` to confirm broadcasting to chain 1; `04-register` approves the locally-measured PCR0, renounces the v5 portal's ownership, then raises the fleet to its floor (prod: 2 hosts) and waits for the registrar lambda to register each enclave. `03-enclave-fleet` is slow (local EIF build + image pushes + AWS resource creation).

Verify the published entry before go-live — the v5 tuple (portal, pool, operationExecutor, enclave) must be present and the v4 entry untouched:

```bash
aws s3 cp s3://oxide-env-registry-prod/prod.json - | jq '(.versions | keys), .versions.v5.current'
```

## 4. Go-live: resolver cutover + smoke

`07-resolver-cutover` is the flip: it repoints the shared resolver record (deposit pool + resolver L2 address) from v4 to v5, so new deposits resolve to v5 from this moment.

```bash
deploy/deploy --env prod --version v5 --from 07-resolver-cutover
```

`09-smoke` printing "All checks passed" means done.

### Verify the resolver gateway

```bash
curl -s "$(aws ssm get-parameter --name /oxide/prod/shared/resolver-service-url --query Parameter.Value --output text)/health"
```

A 504 after ~30 s means the service (or host) is down.

## 5. Freeze v4

The freeze is a plain permissionless L1 call from any funded EOA (the v4 portal is ownerless, so there is no owner path):

```bash
cast send 0x1E6142c98D83c8D14b09668d90583E940A646458 'freeze()' \
  --rpc-url https://mainnet.infura.io/v3/298aba3b6b0e4f7cad221c55fd6eb65a --private-key "$KEY"
cast call 0x1E6142c98D83c8D14b09668d90583E940A646458 '$frozen()(bool)' \
  --rpc-url https://mainnet.infura.io/v3/298aba3b6b0e4f7cad221c55fd6eb65a            # must print true
```
