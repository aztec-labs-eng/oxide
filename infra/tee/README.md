# TEE Terraform foundation

For the separate, environment-independent public artifact publisher and its
registry in the existing AWS account, see [public TEE artifacts](PUBLIC_ARTIFACTS.md).

## Fleet apply entry point

The [infrastructure workflow](../../.github/workflows/tee-infra.yml) selects a
fleet by ID (such as `flt-v1` or `flt-sky-v3`). For a first rollout, pass
the four catalog references from the bridge, host, registrar, and router
publishers. Each reference is `{path,sha256}` under the environment profile's
`catalogPrefix`; the private bucket is the `RELEASE_BUCKET` input
that `infra/root` exports to SSM. The helper downloads and checks the
records, requires the host release to have been built for the selected
bridge (any revision of it), and writes temporary Terraform inputs. There is
no checked-in fleet selection.

A host release ID (`enc-<12 hex>`) hashes the bridge, the enclave PCR0 and the host runtime and
proxy bundle hashes. It leaves out the source commit and the EIF file hash, which change on every
build while the enclave stays the same, so a build of an unchanged enclave and bundles reuses the
published release (`deployments/host/<id>/current.json`) and the fleet keeps its hosts.

The registrar and router images and their task-definition versions are content-addressed. The
workflow keeps the source commit in its build receipt and immutable ECR tag, but not in the image
configuration or deployable service record. A build with identical runtime bytes therefore reuses
the image digest and leaves the services stack unchanged; changed runtime bytes replace only the
affected task definition.

The first rollout fixes the fleet's bridge: the fleet record depends on the
bridge by identity, and a later rollout that names another bridge is refused
before anything is applied. Several fleets can serve one bridge; they share
its host release and the release's approved PCR0, and each gets its own security groups,
services, host pool, state keys and hostname (`<fleet ID>.<domain>`).
Resources are named `oxide-tee-<environment>-<fleet ID>`, shortened with a
hash suffix where an AWS limit requires. The three state keys are
`tee/<environment>/<fleet ID>/<root>/terraform.tfstate`.

The deployment coordinator calls the infrastructure workflow's `provision`
stage once for platform, services, registrar keys, and the host pool, then calls
`verify-publish` separately. Provisioning reads existing services state before
the count-zero apply, so a retry after services were created does not stop a
running registrar. The direct commands below show the initial rollout order.

Local commands use the same inputs:

```sh
export AWS_PROFILE=zkmoney-dev AWS_REGION=eu-west-2 TARGET_ENVIRONMENT=dev
source deployer/bash/shared/load_deploy_env.sh ENCLAVE_RELEASE_BUCKET=RELEASE_BUCKET \
  TEE_STATE_BUCKET ALERTS_TOPIC_ARN RELEASES_KMS_KEY_ARN
export TEE_BRIDGE_REFERENCE=$(jq -c . bridge-ref.json)
export TEE_HOST_REFERENCE=$(jq -c . host-ref.json)
export TEE_REGISTRAR_REFERENCE=$(jq -c . registrar-ref.json)
export TEE_ROUTER_REFERENCE=$(jq -c . router-ref.json)
corepack yarn deploy:build
fleet=flt-v1
out=.context/008/tee-infra
bash deployer/bash/tee/apply_tee.sh platform "$fleet" "$out"
bash deployer/bash/tee/apply_tee.sh services "$fleet" "$out" all 0
# Seed this fleet's signing identities after services creates their containers.
export TEE_FLEET_ID=$fleet
bash deployer/bash/tee/seed_registrar_funded_keys.sh "$out/services-outputs.json"
# The workflow then tops up the registrar's L1 key and L2 operator account from the operations funder:
#   fund_l1_key <registrar/l1-private-key ARN> 200000000000000000 500000000000000000
#   fund_l2_account <registrar/operator ARN> initializerless 10000000000000000000 100000000000000000000
bash deployer/bash/tee/apply_tee.sh services "$fleet" "$out" all 1
bash deployer/bash/tee/apply_tee.sh releases "$fleet" "$out"
# Build the public sealed probe before the final local gate.
(cd yarn-project && corepack yarn install --immutable && \
  corepack yarn workspace @oxide/oxide-lib build && \
  corepack yarn workspace @oxide/telemetry build && \
  corepack yarn workspace @oxide/tee-router build && \
  corepack yarn workspace @oxide/tee-registrar build)
bash deployer/bash/tee/publish_verified_fleet.sh "$fleet" "$out"
```

The final command reads the three applied Terraform states, requires completed
ECS deployments with running tasks on the selected image revisions, a healthy
InService host, a live READY lease, and a public
HPKE-sealed RPC response from that READY host, then publishes an immutable
fleet record. It advances
`oxide-poc/dev/deployments/fleet/<fleet-id>/current.json` only after those
checks pass. The pointer update uses S3 `If-None-Match` for a new fleet or
`If-Match` against the revision the prepare step read for an update. A
failed apply or readiness check leaves the pointer unchanged, and a rollout
that changes nothing publishes nothing. The registrar itself requires a
fresh sealed host probe before writing READY.

For a later rollout, `current.json` supplies omitted component references:
the bridge revision from the fleet's `requires.bridge`, and the host and
service records from the current revision. Set only the override you want,
for example:

```sh
unset TEE_BRIDGE_REFERENCE TEE_HOST_REFERENCE TEE_REGISTRAR_REFERENCE
export TEE_ROUTER_REFERENCE=$(jq -c . new-router-ref.json)
bash deployer/bash/tee/update_tee_fleet.sh "$fleet" "$out"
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
selection. `corepack yarn deploy resolve_tee_host_ami` checks the shared AMI's account, ownership,
architecture, and availability when preparing a host apply. The applied AMI is
recorded in the fleet result, never in the host release.

## Roots and runtime

`platform/` reads the environment's [shared network](../root/NETWORK.md)
from SSM and defines fleet security groups, identity registry, and role policies.
`services/` defines
the ECS services, public HTTPS ingress, lifecycle worker resources, and
registrar secret. `releases/` reads and hashes the selected host record and
creates a Nitro host pool. The three state keys are
`tee/<environment>/<fleet ID>/<root>/terraform.tfstate` in the restricted
state bucket.

The host instance role reads only its selected host record, EIF, runtime, and
proxy paths. User data verifies the host record and bundles before installing
code. `boot-tee` verifies the record, EIF hash, and measured PCRs before
launch. The registrar reads the selected host record, the bridge revision that
host was built with (its `requires.bridge`) and that revision's L2 artifact;
its attestation and sealed readiness checks control admission.

The release root reads platform outputs for subnets, security group, and proxy
port. The services root reads the same platform state and the ingress
certificate from SSM. Review the registrar RPC egress CIDRs and seed the
fleet's signer and operator secrets before starting the registrar. Shared
credentials are referenced directly and the public node URL comes from SSM.
The apply script requires
the registrar to be running before creating a host pool.
