# Fresh dev fleet run

This runbook is for the **next** dev fleet. The recorded `004` run below is
historical and does not need conversion. Complete the implementation checks
in [the catalog plan](deployment-catalog-implementation-plan.md) before
changing live stacks.

## Prepare the fresh run

Inventory every applied non-root Terraform state and retain state snapshots and
a compatible checkout for destruction. Destroy old non-root stacks in reverse
dependency order: TEE releases, services, platform, then any applied resolver
and relayer runtime/foundation roots. Preserve the root bucket, keys, ECR,
certificates, and other root resources. Historical on-chain contracts remain.

Create and commit a fresh bridge seed,
`deployments/seeds/<environment>/<bridge ID>.json`, and check the
environment's `chain` in `deployments/environments/<environment>.json`. Every unit ID uses 1-4
lowercase letters followed by `-vN`, for example `brg-v8`, `flt-v8`, `chn-v8`, `rly-v8`,
`ns-v8` and `dep-v8`; the environment is not part of the ID. Use clean
checkouts for core and host builds. Keep generated JSON and logs in ignored
`dist/` or `.context/`. Check the dev AWS account, region, SSM secrets,
Etherplan backend, releases bucket, ECR repositories, host AMI, and ingress
certificate. Fund the L1 deployer and Portal owner and prepare the L2 token
fees as described by the core workflow.

## Publish the four inputs

1. Run the real [core workflow](../.github/workflows/core-contract-deploy.yml)
   with the bridge ID. Save its `core-ref.json`, inspect the Portal creation
   proof, and verify the L2 token artifact at
   `oxide-poc/dev/artifacts/contracts/l2-token/...`.
2. Run the [host build](../.github/workflows/tee-release.yml) for the
   environment with that `{path,sha256}`. Review `dist/tee-release/host-release.json` and
   `host-ref.json`, including the core reference, EIF hash, and PCRs.
3. Run [service builds](../.github/workflows/tee-services.yml) in the
   environment for `both` or each selected service. Save `registrar-ref.json` and `router-ref.json`.
   Check the records against their ECR digests.
4. Run the [PCR0 approval workflow](../.github/workflows/tee-pcr0-approval.yml)
   with `host-ref.json`. Record the verified owner transaction evidence.

The host and service builds can run in parallel after core. A GitHub artifact
may carry evidence for inspection; it is never a deployment input for a later
workflow.

## Deploy and verify

Dispatch [Apply TEE infrastructure](../.github/workflows/tee-infra.yml) with
`fleet_id` and the four JSON references. The first rollout fixes the fleet's
bridge; a second fleet of the same bridge reuses the same host release and
PCR0 approval. For a first run, use stages
`platform`, `services-bootstrap`, `seed-registrar`, `services-start`,
`releases`, then `verify-publish`. The seed stage takes the funded registrar
secret from the GitHub environment. The final stage records the applied
Terraform outputs and readiness result and advances `current.json` only on
success. [Manual commands](../infra/tee/README.md#fleet-apply-entry-point)
use the same scripts and references.

Confirm host registration, READY state, and a public sealed RPC response. Run
the remaining non-root stack stages and their readiness checks for the full
end-to-end result. Then inspect the immutable fleet record and
`oxide-poc/dev/deployments/fleet/<fleet-id>/current.json` against the running
host, AMI, and ECR digests.

Exercise a service-only image update with the `update` stage and only a service
reference override; its host plan should have no changes. Exercise a host
selection with a new host reference while keeping service records pinned. The
host update keeps the old pool in the registrar's reviewed set until the new
release is READY, then drains the old pool before removing its selection. The final gate
checks running ECS task revisions and repeats public readiness before advancing
`current.json`.
These update runs start from the last verified `current.json`, and a run
that changes nothing publishes nothing. Public CDN catalog delivery is a
separate later change after the whole stack succeeds.

## Historical 004 run

The IDs, paths and resource names below predate the unit ID grammar and the
environment-scoped names; they are kept as recorded.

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
through `seed_secrets.sh`. Their public funding addresses are L1
`0x9fFeA70b3FAC433De28b9043D29EEB615Da9A23C` and L2
`0x2f1dd772a516db10d89fa2b8f0f2b6b2e8d6f62948a90ec67083932ff960ed7d`.
The L1 address had zero ETH immediately after creation. The services plan to
start one registrar is saved: four additions, one change, no deletions. Do not
apply it until both signers are funded.
