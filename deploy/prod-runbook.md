# Oxide v5 mainnet deployment runbook

v5 deploys as an additional version onto the live prod environment. Everything version-independent — the AWS account bootstrap, secrets and env signing keys, the shared L1 contracts (CertManager, NitroValidator, the token / price-feed handles), and the env-level services stack (`deploy/deploy-env`) — is already live from the v4 deploy and is not touched here. This runbook covers only the version-scoped work: the version seed plus the `deploy/deploy` pipeline, which reads the shared handles from SSM and writes only under `/oxide/prod/versions/v5/` and the `versions.v5` key of the env-registry document (the v4 entry is preserved).

Note: `infra/modules/deploy-role/main.tf` gained IAM perms on this branch (`ssm:DeleteParameter`, KMS grant ops). They matter only for CI-driven deploys, not this laptop run — re-apply the prod bootstrap at leisure, not as part of this deploy.

## 0. One-time machine setup

Install aztec toolchain (`curl -fsSL https://install.aztec.network | VERSION=5.0.1 bash`).

Clone the repo and build:

`git clone https://github.com/aztec-labs-eng/oxide.git`
`cd oxide && git fetch origin v5 && git checkout v5`
`./bootstrap.sh`

## 1. Version seed

Discover the live rollup version — v5 targets the 5.0.x canonical rollup, whose version differs from v4's pin:

```bash
AZTEC_NODE_URL=https://v5.mainnet.rpc.aztec-labs.com/b37edd1b155ab285dced26787c618331 node yarn-project/scripts/dest/deploy/resolve_aztec_deployment.js
```

Seed with the printed `OXIDE_ROLLUP_VERSION`:

```bash
deploy/deploy seed --env prod --version v5 \
  --aztec-node-url https://v5.mainnet.rpc.aztec-labs.com/b37edd1b155ab285dced26787c618331 \
  --rollup-version 4248422647
```

No `--relayer-key`: prod runs no first-party relayer, and the seed rejects the flag there.

## 2. The version deploy (stops before go-live)

Precondition: the deployer EOA holds >= 200 $AZTEC for Fee Juice (fee-juice bridges for the operator + resolver L2 accounts).

```bash
deploy/deploy --env prod --version v5 --pricing-config deploy/pricing/prod.json --plan             # build + forge fork-simulation of the L1 tuple, zero txs
deploy/deploy --env prod --version v5 --pricing-config deploy/pricing/prod.json --to 05-registry   # the real thing
```

Runs build → 01-l1 → 02-l2 → 03-enclave → 04-register → 05-registry (`06-relayer` / `08-fund-subsidies` are always skipped on prod; `07-resolver-cutover` / `09-smoke` follow in step 3). At the keyboard: `01-l1` prompts you to type `v5` to confirm broadcasting to chain 1, and `04-register` ends by renouncing the v5 portal's ownership. `03-enclave` is slow (EC2 + EIF build).

Verify the published entry before go-live — the v5 tuple (portal, pool, operationExecutor, enclave) must be present and the v4 entry untouched:

```bash
aws s3 cp s3://oxide-env-registry-prod/prod.json - | jq '(.versions | keys), .versions.v5.current'
```

## 3. Go-live: resolver cutover + smoke

`07-resolver-cutover` is the flip: it repoints the shared resolver record (deposit pool + resolver L2 address) from v4 to v5, so new deposits resolve to v5 from this moment. The v4 enclave, portal, and relayers keep serving existing v4 users.

```bash
deploy/deploy --env prod --version v5 --from 07-resolver-cutover
```

`09-smoke` printing "All checks passed" means done.

### Verify the resolver gateway

```bash
curl -s "$(aws ssm get-parameter --name /oxide/prod/shared/resolver-service-url --query Parameter.Value --output text)/health"
```

A 504 after ~30 s means the service (or host) is down.
