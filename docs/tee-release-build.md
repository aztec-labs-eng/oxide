# TEE host and service releases

A new deployment starts with a checked-in `deployments/targets/<bridge-id>.json`.
The core workflow publishes the L2 token artifact and a core receipt. Every
catalog reference is `{path,sha256}`; `path` begins with `oxide-poc/dev/` and
is read from the private releases bucket configured for the job. Readers hash
the bytes after downloading them.

## Host release

Dispatch [Build TEE host release](../.github/workflows/tee-release.yml) with
the core receipt reference. The job checks the core receipt against the live
Portal, builds the EIF twice and compares the builds, rebuilds and publishes
the host runtime and proxy bundles, and publishes one host record. The build
does not select an AMI, approve PCR0, or apply Terraform.

The host record names the same core receipt and contains the host release ID,
source and builder identity, EIF reference and PCR measurements, bridge context,
and the runtime and proxy references. Its key is
`oxide-poc/dev/deployments/host/<host-release-id>/<json-sha>.json`. The
artifacts are under `oxide-poc/dev/artifacts/host/{eif,runtime,proxy}/<file-sha>/`.
The job prints `dist/tee-release/host-ref.json` and runs PCR0 simulation
against that record. Local equivalents are:

```sh
export CORE_RECEIPT_REFERENCE=$(jq -c . core-ref.json)
export ENCLAVE_RELEASE_BUCKET=oxidepoc-releases-dev-537528034684
# Set L1_RPC_URL and the reviewed builder version variables too.
corepack yarn deploy:build
bash tools/deploy/bash/tee/tee_release_prepare.sh
bash tools/deploy/bash/tee/tee_release_build.sh
bash tools/deploy/bash/tee/tee_release_publish.sh
bash tools/deploy/bash/tee/tee_release_finish.sh
```

Use a clean committed checkout on the reviewed eight-core Linux x86_64 builder.
The workflow needs Docker, Nitro CLI, AWS CLI, `jq`, GNU coreutils, Node 24,
and Foundry `cast`. Approve the published host record through the separate
[PCR0 workflow](tee-release-approval.md) before starting the host pool.

## Service image records

Dispatch [Build TEE service image](../.github/workflows/tee-services.yml) with
`registrar`, `router`, or `both`. Each selected image is pushed to ECR by
immutable digest. Only after its digest is available does the job publish a
small S3 record with service name, source commit, and image digest. A failed
image does not get a record. The two services do not embed a core or fleet.

```sh
export ENCLAVE_RELEASE_BUCKET=oxidepoc-releases-dev-537528034684
export TEE_REGISTRAR_ECR_REPOSITORY=537528034684.dkr.ecr.eu-west-2.amazonaws.com/oxidepoc-tee-registrar-dev
export TEE_ROUTER_ECR_REPOSITORY=537528034684.dkr.ecr.eu-west-2.amazonaws.com/oxidepoc-tee-router-dev
corepack yarn deploy:build
bash tools/deploy/bash/tee/tee_service_release.sh both
```

The outputs are `dist/tee-services/{registrar,router}-ref.json`. The records
live at `oxide-poc/dev/deployments/service/<service>/<json-sha>.json`.

## Fleet selection

The [infrastructure workflow](../.github/workflows/tee-infra.yml) takes the
fleet ID and all four references for a first deployment. After a verified
rollout, `current.json` supplies the previous selection; a dispatch may
specify only the references it changes. A service-only update leaves the host
and AMI pinned. A host update keeps both service records. The fleet record
is published only after Terraform outputs and runtime readiness agree.
