# TEE host and service releases

A new deployment starts with a checked-in bridge seed,
`deployments/seeds/<environment>/<bridge ID>.json`, such as
`deployments/seeds/dev/brg-008.json`. The core workflow publishes the L2
token artifact and a core receipt. Every catalog reference is
`{path,sha256}`; `path` begins with `oxide-poc/<environment>/` and is read
from the private releases bucket configured for the job. Readers hash the
bytes after downloading them.

## Host release

Dispatch [Build TEE host release](../.github/workflows/tee-release.yml) with
the environment and the core receipt reference. The job checks the core receipt against the live
Portal, builds the EIF twice and compares the builds, rebuilds and publishes
the host runtime and proxy bundles, and publishes one host record. The build
does not select an AMI, approve PCR0, or apply Terraform.

The host record is an artifact, not a unit: it has no `current.json`, and
its ID, `enc-<12 hex>`, hashes the bridge ID, source commit, core revision,
EIF, runtime and proxy bundles. It records its bridge as `requires.core`, an
identity dependency whose `ref` is the core revision the enclave was built
with, so every fleet of that bridge can run the same release and share its
one approved PCR0. The record also contains the source and builder identity,
EIF reference and PCR measurements, bridge context, and the runtime and
proxy references. Its key is
`oxide-poc/<environment>/deployments/host/<host release ID>/<json-sha>.json`. The
artifacts are under `oxide-poc/<environment>/artifacts/host/{eif,runtime,proxy}/<file-sha>/`.
The job prints `dist/tee-release/host-ref.json` and runs PCR0 simulation
against that record. Local equivalents are:

```sh
export CORE_RECEIPT_REFERENCE=$(jq -c . core-ref.json)
export AWS_PROFILE=zkmoney-dev TARGET_ENVIRONMENT=dev
source tools/deploy/bash/shared/load_deploy_env.sh ENCLAVE_RELEASE_BUCKET=RELEASE_BUCKET L1_RPC_URL
# Set the EXPECTED_* builder pins from the workflow too.
corepack yarn deploy:build
bash tools/deploy/bash/tee/tee_release_prepare.sh
bash tools/deploy/bash/tee/tee_release_build.sh
bash tools/deploy/bash/tee/tee_release_publish.sh
bash tools/deploy/bash/tee/tee_release_finish.sh
```

Use a clean committed checkout on the reviewed eight-core Linux x86_64 builder.
The workflow needs Docker, Nitro CLI, AWS CLI, `jq`, GNU coreutils, Node 24,
and Foundry 1.7.1 `cast`, which it installs. Approve the published host record
through the separate [PCR0 workflow](tee-release-approval.md) before starting
the host pool.

## Service image records

Dispatch [Build TEE service image](../.github/workflows/tee-services.yml) with
the environment and `registrar`, `router`, or `both`. Each selected image is pushed to ECR by
immutable digest. Only after its digest is available does the job publish a
small S3 record with service name, source commit, and image digest. A failed
image does not get a record. The two services do not embed a core or fleet.

```sh
export AWS_PROFILE=zkmoney-dev TARGET_ENVIRONMENT=dev
source tools/deploy/bash/shared/load_deploy_env.sh ENCLAVE_RELEASE_BUCKET=RELEASE_BUCKET \
  TEE_REGISTRAR_ECR_REPOSITORY TEE_ROUTER_ECR_REPOSITORY
corepack yarn deploy:build
bash tools/deploy/bash/tee/tee_service_release.sh both
```

The outputs are `dist/tee-services/{registrar,router}-ref.json`. The records
live at `oxide-poc/dev/deployments/service/<service>/<json-sha>.json`.

## Fleet selection

The [infrastructure workflow](../.github/workflows/tee-infra.yml) takes the
fleet ID (`flt-<digits>`) and all four references for a first rollout,
which fixes the fleet's bridge. After a verified rollout, `current.json`
supplies the previous selection; a dispatch may specify only the references
it changes, and a core reference must name a revision of the fleet's own
bridge. A service-only update leaves the host and AMI pinned. A host update
keeps both service records. A second fleet of the same bridge takes the same
host release. The fleet record is published only after Terraform outputs and
runtime readiness agree, and a rollout that changes nothing publishes
nothing.
