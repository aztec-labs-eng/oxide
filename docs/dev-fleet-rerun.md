# Dev bridge and TEE fleet rerun

This is the operator log for a fresh `brg-dev-cust-004` deployment on Sepolia.
It follows the same deployment scripts as the [core](../.github/workflows/core-contract-deploy.yml),
[TEE release](../.github/workflows/tee-release.yml),
[PCR0 approval](../.github/workflows/tee-pcr0-approval.yml), and
[TEE infrastructure](../.github/workflows/tee-infra.yml) workflows. Record the
verified commands, references, and results as the `004` run progresses.

During the run, write evidence to ignored `.context/004-run-log.md` so the
clean-tree checks keep passing. Copy verified results into this runbook after
the clean-gated deployment and release builds.

The scope ends when the host has registered and the fleet endpoint works.
Portal ownership renouncement and the public Oxide manifest are later steps.

## Identity and handoffs

| Item | Value for this run | Produced by |
| --- | --- | --- |
| Target | `deployments/targets/brg-dev-cust-004.json` | Checked-in input |
| Bridge ID | `brg-dev-cust-004` | Target preparation |
| Etherplan workspace | `dev__brg-dev-cust-004` | Target preparation |
| Fleet ID | `flt-dev-cust-004` | TEE release preparation |
| Enclave ID | `enc-dev-cust-004-<release-hash>` | TEE release build |
| Core receipt reference | `{bucket,key,versionId,sha256}` | Core deployment |
| TEE release receipt reference | `{bucket,key,versionId,sha256}` | TEE release finish |

The core preparer writes ignored `dist/core-deployment/dev/brg-dev-cust-004/target.json`
and `main.ethpvars`. The core deployer reads their derived values from the
environment. GitHub Actions uses `GITHUB_ENV` to carry those values between
steps; a local operator exports the same values below. The **receipt handoff**
starts when the core receipt is published to S3. Etherplan separately uses its
S3 remote backend during core deployment. The TEE release downloads the exact
core receipt version and later publishes its own receipt. Terraform takes only
the TEE receipt reference.

## Before sending transactions

- Commit the `004` target and deployment code, then use clean committed
  checkouts. The TEE source commit may be later than the core commit; its
  receipt pins the core receipt it consumed. The core and TEE release scripts
  reject a dirty tree. Keep logs and generated inputs in ignored `dist/` or
  `.context/`.
- Use AWS account `537528034684` in `eu-west-2`. Confirm the dev SSM deploy
  secrets, Etherplan backend, releases bucket, ECR repositories, shared TEE
  host AMI, and wildcard ingress certificate are available.
- Review the target's Sepolia contracts, feed, economics, Portal owner, subsidy
  owner, and ClaimFPC class ID. Fund the L1 deployer and Portal owner, and
  arrange Fee Juice for the new L2 deployer/token flow. Record the balances
  before deploying.
- Install Node 24, Yarn dependencies, Foundry, and the pinned Aztec toolchain.
  The TEE build later needs the reviewed eight-core Linux builder described in
  [TEE release build](tee-release-build.md).

## 1. Deploy core and publish its receipt

Set these non-secret values to the same reviewed values that the core workflow
uses. The SSM wrapper supplies the L1 RPC, Aztec endpoint and API key, deployer
keys, ClaimFPC password hash, and temporary owner keystore files to each child
command. Do not print those values into the run log.

```sh
export AWS_PROFILE=zkmoney-dev AWS_REGION=eu-west-2
export TARGET_FILE=brg-dev-cust-004.json TARGET_ENVIRONMENT=dev
export CORE_PORTAL_OWNER='REPLACE_WITH_REVIEWED_OWNER_ADDRESS'
export CORE_CLAIM_FPC_CLASS_ID='REPLACE_WITH_REVIEWED_CLASS_ID'
export ETHERPLAN_DEPLOYERS='REPLACE_WITH_FUNDED_L1_DEPLOYER_ADDRESS'
export ETHERPLAN_MAX_SPEND_WEI='REPLACE_WITH_REVIEWED_WEI_LIMIT'
export L2_TOKEN_NAME='REPLACE_WITH_REVIEWED_TOKEN_NAME'
export L2_TOKEN_SYMBOL='REPLACE_WITH_REVIEWED_TOKEN_SYMBOL'
export L2_TOKEN_DECIMALS='REPLACE_WITH_REVIEWED_TOKEN_DECIMALS'
export AZTEC_LOCAL=false
export CORE_RELEASE_BUCKET=oxidepoc-releases-dev-537528034684
export ETHERPLAN_BACKEND_ENVIRONMENT=dev ETHERPLAN_REQUIRE_BACKEND=1

corepack yarn install --immutable
corepack yarn deploy:build
node infra/root/with_deploy_env.mjs -- \
  bash tools/deploy/bash/bridge/prepare_bridge_deployment.sh
```

Set `ETH_VERIFICATION_RPC_URL` to the reviewed fallback Sepolia RPC when
Etherplan needs creation replay. Do not leave any `REPLACE_WITH_` value in the
environment when starting deployment.

Export the public values written by preparation. `select_bridge_backend.sh`
checks the workspace/backend pairing; it does not load secrets.

```sh
core_dir=dist/core-deployment/dev/brg-dev-cust-004
target="$core_dir/target.json"
export BRIDGE_ID=$(jq -er .bridgeId "$target")
export WORKSPACE=$(jq -er .workspace "$target")
export ETHERPLAN_OWNER=$(jq -er .owner "$target")
export EXPECTED_L1_GENESIS_HASH=$(jq -er .genesisHash "$target")
export CORE_ROLLUP_VERSION=$(jq -er .rollupVersion "$target")
export CORE_TARGET_SHA256=$(jq -er .targetSha256 "$target")
export CORE_VARS_FILE=$(jq -er .varFile "$target")
export CORE_FPC_BENEFICIARY=$(jq -er .fpcBeneficiary "$target")
export CORE_CLAIM_FPC_SALT=$(jq -er .claimFpcSalt "$target")
export L2_DEPLOYMENT_SALT=$(jq -er .l2TokenSalt "$target")
export CORE_OUTPUT_DIR=$core_dir
bash tools/deploy/bash/bridge/select_bridge_backend.sh
node infra/root/with_deploy_env.mjs -- \
  bash tools/deploy/bash/bridge/deploy_bridge_contracts.sh
```

Review `core.json` and `core-ref.json` in `$core_dir`. The entry point saves
the initial Etherplan plan, makes a read-only post-apply plan to recover the
verified Portal creation proof, publishes the class-matched `OxideToken.json`
artifact, and includes both pins in the core receipt. Save the exact
`core-ref.json`; do not select an S3 object's latest version by name. The L2
token must reach the proven tip before the later PCR0 approval call.

## 2. Build and publish the TEE release

On the Linux builder, check out the reviewed TEE source commit. Transfer only
the core receipt reference, save it as `core-ref.json`, and provide its value
as `CORE_RECEIPT_REFERENCE`. Set
`ENCLAVE_RELEASE_BUCKET`, `TEE_REGISTRAR_ECR_REPOSITORY`,
`TEE_ROUTER_ECR_REPOSITORY`, `EXPECTED_BUILDX_VERSION`, and
`EXPECTED_NITRO_BLOBS_SHA256` to the reviewed workflow values. Set the pinned
Docker, BuildKit, and Nitro CLI versions as in the
[TEE release workflow](../.github/workflows/tee-release.yml). Use AWS
credentials for the dev account.

```sh
export CORE_RECEIPT_REFERENCE=$(jq -c . < core-ref.json)
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false \
  corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
node infra/root/with_deploy_env.mjs -- \
  bash tools/deploy/bash/tee/tee_release_prepare.sh
bash tools/deploy/bash/tee/tee_release_build.sh
bash tools/deploy/bash/tee/tee_release_publish.sh
node infra/root/with_deploy_env.mjs -- \
  bash tools/deploy/bash/tee/tee_release_finish.sh
```

Review `dist/tee-release/release-receipt.json` and retain
`release-receipt-ref.json`. The finish script simulates PCR0 approval and
publishes the candidate lock; it does not submit the owner transaction.
The Portal deployment block in this release receipt must agree with the
pinned core receipt.

## 3. Approve PCR0

Use the same approval implementation the workflow calls. The release receipt
itself contains the pinned manifest reference accepted by this script. It
checks the L2 token at the proven tip before submitting a new owner call.

```sh
node infra/root/with_deploy_env.mjs -- \
  bash tools/deploy/bash/tee/tee_pcr0_approval.sh approve \
    dist/tee-release/release-receipt.json
```

Save the approval transaction hash and verified result. If confirmation
waiting is interrupted, pass the existing transaction hash as the script's
third argument; do not send a second approval blindly. This step does not
renounce Portal ownership.

## 4. Apply the TEE roots

Use the same receipt reference for all roots. The
[apply script](../tools/deploy/bash/tee/apply_tee.sh) downloads and checks that
exact version, derives the fleet's state keys, then plans and applies each
root. Run `plan` and review the saved plan before `apply-plan` where needed.

```sh
ref=dist/tee-release/release-receipt-ref.json
out=.context/tee-infra-004
bash tools/deploy/bash/tee/apply_tee.sh platform "$ref" "$out"
bash tools/deploy/bash/tee/apply_tee.sh services "$ref" "$out" all 0
export TEE_REGISTRAR_FUNDED_KEYS_FILE='/private/path/registrar-funded-keys.json'
bash tools/deploy/bash/shared/seed_env_secrets.sh infra/tee/env.json \
  "$out/services-outputs.json" --require TEE_REGISTRAR_FUNDED_KEYS
bash tools/deploy/bash/tee/apply_tee.sh services "$ref" "$out" all 1
bash tools/deploy/bash/tee/apply_tee.sh releases "$ref" "$out"
```

Before starting the registrar, review the dev HTTPS RPC egress rule and seed
the funded-keys secret with `AZTEC_NODE_API_KEY`. Confirm the registrar is
running before the releases apply;
the script checks that condition. After the host pool launches, verify the
registrar's registration record, host health, router health, and
`flt-dev-cust-004.oxide.dev.zk.money` response.

## Run record

Keep secrets and private key material out of this file. Detailed transient
builder logs are in ignored `.context/004-run-log.md`.

| Gate | Evidence | Result |
| --- | --- | --- |
| Clean source commit and target SHA256 | `f100de85c66f7dfdac9d1acf4b67e84ddfb67902`; `94857f355e4fcb263db58666453ff335886faa7a1b12f4a0bbba01661705e5b0` | Passed |
| L1/L2 signer balances and ClaimFPC funding | L1 deployer `0.09464` ETH, owner `0.09972` ETH at preflight; L2 deployment reached checkpointed | Passed |
| Core receipt reference and Portal creation proof | `deployments/dev/bridge/brg-dev-cust-004/548354536b7f6ce22050d6a3be969e11990821d8a94d24a3dd08012be7a22292.json`, version `ZzJ6XEfdJ_Vw.gk2Bm_aLV8lfEOGs3As`; Portal `0x8de12c0372f854ef3b46127dba54c2bea10d9662`, creation tx `0x556577fc4ff3799345c0c62425347a9714ecec1bf23a417c006d24092c89084f` | Passed |
| Proven token class ID and artifact reference | Token `0x2f33d4168c68dcf00b4c2ef5dcb2cca8bb07c6aabde6b3bad09685978a37efba`, class `0x1979a8fdbb3e928c486554559baa63a9c81a143a9a7741f1bc9195f549198013`; artifact `artifacts/l2-token/6629a5f0f5927b2fe9ac96eaf384ab3716dbd2bef0f2bb95b1b7b908dc2289b5/OxideToken.json`, version `DthKXINwIUrroqFsKSvvQRPX.NrI4pks`; Portal slot matched at proven block `99125` | Passed |
| TEE release receipt and enclave ID | `enc-dev-cust-004-f177eaf10767`; `deployments/dev/enclave/enc-dev-cust-004-f177eaf10767/receipts/7019cb46553bf430816e9b0da8bee1b05609cb5b42b62981d9656ae9a7d6e397.json`, version `tDuQ1IYH3CnZyPlTrLdh53oCgzbaiycu` | Passed |
| PCR0 approval transaction | `0x05e85e5fafba732483e4d09f9db1b90df70a4808083169e4dacb08455cc989c1`; PCR0 `0x15cf7dd48093106ade4b8d7b49adb94f95e28a0cc369c3e105a2c088cd444547`; on-chain mapping verified after 12 confirmations | Passed |
| Platform, services, and releases state outputs | Platform: 57 additions, VPC `vpc-0285399a26842d3bd`; services with registrar at zero: 44 additions, router URL `https://flt-dev-cust-004.oxide.dev.zk.money`; releases: 11-add saved plan, awaiting registrar | Partial |
| Host registration and fleet endpoint | Two router targets healthy; `/health` returned HTTP 200. No host pool yet | Pending host |

### Etherplan verification recovery

The first `004` apply sent five wave-one L1 transactions, then could not verify
the successful `certManager` transaction
`0x3b6a32841934ad31bdaa2245a4f010c232596bc889364caba69c8452bf8f10f7`.
The primary Sepolia RPC could not perform the historical state-override replay.
Etherplan 0.0.8-beta retried provider replay failures for its default
300,000 ms verification window, starting at 500 ms and capping delays at 10 s.
It stopped with `retryable=true` and did not write remote state; it did not
fail on the first unsuccessful verification request.

We tested `https://ethereum-sepolia-rpc.publicnode.com` at the same receipt
block and got the expected state-override result and canonical block hash.
We reran the **saved plan** through `run_etherplan apply`, retaining the
primary RPC and setting `ETH_VERIFICATION_RPC_URL` to that endpoint. Etherplan
verified the original transaction hash, finished all 13 L1 deployments, and
wrote remote state with 16 resources. Its journal does not record which RPC
served each retry. The evidence shows that fallback was configured and
recovery succeeded, but does not prove which endpoint returned the successful
verification response.

The first approval attempt did not send an owner transaction: at that check the
token existed at the proven tip, but its Portal storage was still zero there.
At checkpointed block `99117` the Portal slot held the expected
`0x8de12c0372f854ef3b46127dba54c2bea10d9662`; the proven tip was block
`99091`. The proven tip later reached block `99125`, where the Portal slot
matched; the checked-in approval script then sent and verified the transaction
recorded above.

The first services plan exposed an AWS 32-character limit on load balancer and
target group names. Commit `f88424a4` shortened those two names to
`oxide-flt-dev-cust-004-router`. The revised plan and apply succeeded. The
registrar secret path exists but its funded value has not been seeded, and the
registrar service remains at zero tasks. Dedicated registrar keys were seeded
through `seed_env_secrets.sh`. Their public funding addresses are L1
`0x9fFeA70b3FAC433De28b9043D29EEB615Da9A23C` and L2
`0x2f1dd772a516db10d89fa2b8f0f2b6b2e8d6f62948a90ec67083932ff960ed7d`.
The L1 address had zero ETH immediately after creation. The services plan to
start one registrar is saved: four additions, one change, no deletions. Do not
apply it until both signers are funded.
