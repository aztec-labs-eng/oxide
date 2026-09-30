# TEE Terraform foundation

## Fleet apply entry point

The [infrastructure workflow](../../.github/workflows/tee-infra.yml) selects a
fleet by ID. For a first deployment, pass the four catalog references from
the core, host, registrar, and router publishers. Each reference is
`{path,sha256}` under `oxide-poc/dev/`; the private bucket comes from
`ENCLAVE_RELEASE_BUCKET`. The helper downloads and checks the records, requires
the host to name the selected core, and writes temporary Terraform inputs.
There is no checked-in fleet selection.

Local commands use the same inputs:

```sh
export AWS_PROFILE=zkmoney-dev AWS_REGION=eu-west-2
export ENCLAVE_RELEASE_BUCKET=oxidepoc-releases-dev-537528034684
export TEE_CORE_REFERENCE=$(jq -c . core-ref.json)
export TEE_HOST_REFERENCE=$(jq -c . host-ref.json)
export TEE_REGISTRAR_REFERENCE=$(jq -c . registrar-ref.json)
export TEE_ROUTER_REFERENCE=$(jq -c . router-ref.json)
corepack yarn deploy:build
fleet=flt-dev-cust-005
out=.context/tee-infra-005
bash tools/deploy/bash/tee/apply_tee.sh platform "$fleet" "$out"
bash tools/deploy/bash/tee/apply_tee.sh services "$fleet" "$out" all 0
export TEE_REGISTRAR_FUNDED_KEYS_FILE=/private/path/registrar-funded-keys.json
bash tools/deploy/bash/shared/seed_env_secrets.sh infra/tee/env.json \
  "$out/services-outputs.json" --require TEE_REGISTRAR_FUNDED_KEYS
bash tools/deploy/bash/tee/apply_tee.sh services "$fleet" "$out" all 1
bash tools/deploy/bash/tee/apply_tee.sh releases "$fleet" "$out"
# Build the public sealed probe before the final local gate.
(cd yarn-project && corepack yarn install --immutable && \
  corepack yarn workspace @oxide/oxide-lib build && \
  corepack yarn workspace @oxide/telemetry build && \
  corepack yarn workspace @oxide/tee-router build && \
  corepack yarn workspace @oxide/tee-registrar build)
bash tools/deploy/bash/tee/publish_verified_fleet.sh "$fleet" "$out"
```

The final command reads the three applied Terraform states, requires completed
ECS deployments with running tasks on the selected image revisions, a healthy
InService host, a live READY lease, and a public
HPKE-sealed RPC response from that READY host, then publishes an immutable
fleet record. It advances
`oxide-poc/dev/deployments/fleet/<fleet-id>/current.json` only after those
checks pass. The pointer update uses S3 `If-None-Match` for a new fleet or
`If-Match` against the previously read ETag for an update. A failed apply or
readiness check leaves the pointer unchanged. The registrar itself requires a
fresh sealed host probe before writing READY.

For a later deployment, `current.json` supplies omitted component references.
Set only the override you want, for example:

```sh
unset TEE_CORE_REFERENCE TEE_HOST_REFERENCE TEE_REGISTRAR_REFERENCE
export TEE_ROUTER_REFERENCE=$(jq -c . new-router-ref.json)
bash tools/deploy/bash/tee/update_tee_fleet.sh "$fleet" "$out"
```

A service-only selection applies `services/` and retains the host and AMI.
A host selection starts the new pool while retaining the old one. The registrar
reviews both releases during the overlap, so the old host remains supported
while the new host registers. After the new host is READY, the update drains
and removes the old pool while the registrar still reviews it. The update then
removes the old registrar selection and repeats readiness before advancing
`current.json`. Both service image records stay pinned. The workflow serializes runs per environment and fleet;
the S3 pointer condition also rejects a concurrent selection change.

Use `plan` followed by `apply-plan` with the same inputs to inspect one root's
saved plan. The input hash prevents applying a saved plan with changed catalog
selection. `resolve_host_ami.mjs` checks the shared AMI's account, ownership,
architecture, and availability when preparing a host apply. The applied AMI is
recorded in the fleet result, never in the host release.

## Roots and runtime

`platform/` defines the VPC, private host and service subnets, S3 gateway and
interface endpoints, identity registry, and role policies. `services/` defines
the ECS services, public HTTPS ingress, lifecycle worker resources, and
registrar secret. `releases/` reads and hashes the selected host record and
creates a Nitro host pool. The three state keys are
`tee/dev/<fleet-id>/<root>/terraform.tfstate` in the restricted state bucket.

The host instance role reads only its selected host record, EIF, runtime, and
proxy paths. User data verifies the host record and bundles before installing
code. `boot-tee` verifies the record, EIF hash, and measured PCRs before
launch. The registrar reads the selected host and core records and the core's
L2 artifact; its attestation and sealed readiness checks control admission.

The release root reads platform outputs for subnets, security group, and proxy
port. The services root reads the same platform state and the ingress
certificate from SSM. Review the registrar RPC egress CIDRs and seed the
funded-keys secret before starting the registrar. The apply script requires
the registrar to be running before creating a host pool.
