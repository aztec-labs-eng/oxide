# TEE Terraform foundation

## Fleet apply entry point

Pass the exact TEE release receipt reference, either as JSON text or as the
existing `dist/tee-release/release-receipt-ref.json` file. The apply script calls
[`prepare_tee_tfvars.sh`](../../tools/deploy/bash/tee/prepare_tee_tfvars.sh),
which downloads that pinned version, checks its SHA256, and writes only the
release-specific Terraform variables. Account and environment values live in
the Terraform roots as defaults.
The apply script only selects `tee/dev/<fleet_id>/<root>/terraform.tfstate`,
plans, and applies. The services root reads the shared ingress certificate
from SSM.

Run the stages in this order, using the same receipt reference each time:

```sh
export AWS_PROFILE=zkmoney-dev
ref=dist/tee-release/release-receipt-ref.json
out=.context/tee-infra
bash tools/deploy/bash/tee/apply_tee.sh platform "$ref" "$out"
bash tools/deploy/bash/tee/apply_tee.sh services "$ref" "$out" all 0
export TEE_REGISTRAR_FUNDED_KEYS_FILE=/private/path/registrar-funded-keys.json
bash tools/deploy/bash/shared/seed_env_secrets.sh infra/tee/env.json \
  "$out/services-outputs.json" --require TEE_REGISTRAR_FUNDED_KEYS
bash tools/deploy/bash/tee/apply_tee.sh services "$ref" "$out" all 1
bash tools/deploy/bash/tee/apply_tee.sh releases "$ref" "$out"
```

The registrar must be running before the releases apply creates a host pool;
the apply script checks that condition. For a separate plan review, use `plan`
instead of `all`, then `apply-plan` with the same root, receipt reference,
output directory, and registrar count. The saved plan is tied to the prepared
inputs. The
[`Apply TEE infrastructure`](../../.github/workflows/tee-infra.yml) workflow
offers these same five stages and calls the same script and secret seeder. Its
runner needs AWS credentials for the configured account. The `seed-registrar`
stage reads the `TEE_REGISTRAR_FUNDED_KEYS` GitHub environment secret; its
value is the JSON object described by [`env.json`](env.json).

The services variables include the Portal creation block and a class-matched,
versioned `OxideToken.json` from the pinned TEE release receipt. The dev
registrar can reach external RPC hosts over HTTPS through the service NAT;
these hosts use changing IPs, so the port-443 CIDR default is `0.0.0.0/0`.
Its funded-keys secret must include the Aztec node API key when the selected
endpoint requires one.

`platform/` defines the dedicated `eu-west-2` network. `releases/` defines a
one-host Nitro pool selected by a reviewed deployment lock. The lock may be a
local file or an exact S3 object version and SHA256. The roots have separate
S3 state keys under `tee/dev/<fleet_id>/`. Create and version the restricted
state bucket before any root is applied. The [integrated release build](../../docs/tee-release-build.md)
produces the lock and its optional S3 reference.

The platform has public subnets for later ingress, private service subnets with
NAT for reviewed registrar RPC destinations, and private host subnets with no
default route. Hosts fetch artifacts through an S3 gateway endpoint and use
interface endpoints for SSM and CloudWatch Logs. The registrar security group
has outbound HTTPS through the service NAT. Router, registrar,
and public listener runtimes are later integrations. The platform now includes
the package 5 DynamoDB identity table, its gateway endpoint, and separate
router-read and registrar-write policies. The policies are attached when those
runtime roles are created; hosts receive neither policy. See
[`docs/tee-identity-registry.md`](../../docs/tee-identity-registry.md).

## 1. Plan the platform

The dev backend bucket and region are configured in each root. Supply the same
`fleet_id` in each root's variables and state key. Resource names derive from
`oxide-tee-<fleet_id>`.

```sh
cd infra/tee/platform
terraform init -reconfigure -backend-config="key=tee/dev/<fleet_id>/platform/terraform.tfstate"
terraform plan -out=platform.tfplan
```

The release root reads the platform's subnet IDs, host security group, and
proxy port from that state. The platform-state bucket is also the default in
the services and releases variables.

## 2. Generate and review a deployment lock

Package 1 publishes the EIF and `release.json`. Package 3's bundle publisher
prints a JSON receipt with exact `bucket`, `key`, `versionId`, and `sha256`
values for the host runtime and proxy. Save that receipt and generate a lock:

```sh
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
AMI_ID=$(AWS_PROFILE=zkmoney-dev node infra/tee/resolve_host_ami.mjs)
corepack yarn deploy publish_tee_host_bundles "$ARTIFACT_BUCKET" \
  dist/tee-host/host-runtime.tar.gz dist/tee-host/proxy.bundle > .context/tee-bundles.json
corepack yarn deploy prepare_lock \
  --enclave-id enc-dev-cust-003-0123456789ab \
  --environment dev \
  --manifest-uri s3://$ARTIFACT_BUCKET/artifacts/enclave/COMMIT/EIF_SHA256/release.json \
  --manifest-version-id MANIFEST_VERSION_ID \
  --expected-manifest-sha256 MANIFEST_SHA256 \
  --bundle-receipt .context/tee-bundles.json \
  --ami-id "$AMI_ID" \
  --output infra/tee/releases/locks/enc-dev-cust-003-0123456789ab.json
```

The generator downloads the selected manifest version and verifies its SHA256
against the independent publisher receipt. It checks the manifest schema and
content-addressed EIF path, then checks both bundle versions against the
bundle receipt hashes. The manifest and bundle source commits must match the
clean checkout's `HEAD`.
Review the generated lock, release source/build record, bridge tuple, and PCR0
approval before using the lock. Add `--publish-lock` to the preparation command
to publish the candidate's exact bytes to a versioned S3 bucket. It prints a
`{bucket,key,versionId,sha256}` reference. Use `--lock-bucket BUCKET` if the
lock belongs in a separate bucket. Alternatively, publish the reviewed local
candidate later with `corepack yarn deploy publish_tee_lock LOCK_FILE
BUCKET`. The lock selects exact objects and the stable AMI; it contains no
copied PCRs or bridge values. Preparation refuses to overwrite an existing
local lock file.

The resolver reads `/oxide/dev/shared/tee-host/ami` in `eu-west-2` and checks
the caller account and AMI ownership, architecture, and availability. For a
reviewed rollback, run `node infra/tee/resolve_host_ami.mjs --ami-id
ami-REVIEWED_OLD_ID`; it validates the historical image the same way. The
resulting lock always pins the exact ID, so a later shared AMI bake does not
change an existing release.

The lock format is:

```json
{
  "schemaVersion": 2,
  "environment": "dev",
  "enclaveId": "enc-dev-cust-003-0123456789ab",
  "manifest": { "bucket": "...", "key": ".../release.json", "versionId": "...", "sha256": "..." },
  "hostRuntimeBundle": { "bucket": "...", "key": ".../host-runtime.tar.gz", "versionId": "...", "sha256": "..." },
  "proxyBundle": { "bucket": "...", "key": ".../proxy.bundle", "versionId": "...", "sha256": "..." },
  "amiId": "ami-..."
}
```

## 3. Plan one reviewed host

The releases root has dev defaults for the platform state bucket and host
sizing. For manual Terraform use, supply the fleet ID and a reviewed local
lock:

```sh
cd infra/tee/releases
terraform init -reconfigure -backend-config="key=tee/dev/<fleet_id>/releases/terraform.tfstate"
terraform plan -var='fleet_id=flt-dev-cust-003' \
  -var='enclave_ids=["enc-dev-cust-003-0123456789ab"]' -out=release.tfplan
```

For a published lock, set `lock_refs` in a reviewed `.tfvars` file instead of
`enclave_ids`. Copy the exact reference returned by the lock publisher:

```hcl
lock_refs = {
  enc-dev-cust-003-0123456789ab = {
    bucket    = "reviewed-artifact-bucket"
    key       = "deployments/dev/enclave/enc-dev-cust-003-0123456789ab/locks/LOCK_SHA256.json"
    versionId = "reviewed-s3-version"
    sha256    = "LOCK_SHA256"
  }
}
```

Terraform downloads that version and checks its raw SHA256 before decoding the
lock. An enclave ID cannot be selected from both a local file and S3 in one
plan. The lock bucket needs read permission for the Terraform runner.

Terraform reads the exact manifest version using its S3 data source. It checks
the raw-byte SHA256 against the lock and stops the plan if the hash, schema,
EIF path, or PCR format is wrong. It derives EIF key/hash, PCR0/1/2, source
commit, and bridge context directly from `release.json`. The S3 data source
uses `download_body = true`, so the read works even if the publisher does not
set a text content type. [AWS provider data-source reference](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/data-sources/s3_object),
[Terraform failure conditions](https://developer.hashicorp.com/terraform/language/validate).

The host AMI contains stable tools: Nitro CLI, Node, socat, AWS CLI, systemd,
and standard OS utilities such as `tar`. User data writes
`/etc/oxide/tee-release.json`, downloads the exact host-runtime and proxy
versions, and checks both SHA256 hashes before installing or starting either.
The host role can read only the pinned manifest and bundle versions and the
EIF key, plus operational SSM/log permissions. Bundle and manifest reads use
`s3:GetObjectVersion` conditioned on `s3:VersionId`.
[S3 policy reference](https://docs.aws.amazon.com/AmazonS3/latest/userguide/amazon-s3-policy-keys.html).

The host-runtime archive contains `bin/boot-tee` and
`systemd/oxide-tee-*.service`. User data stages the verified proxy at
`/var/lib/oxide/artifacts/proxy.bundle`, installs the runtime, and enables its
host unit. Every unit start downloads and verifies the pinned manifest and EIF,
checks Nitro PCRs and the proxy bundle, then starts the enclave path. The
registrar's later on-chain and readiness checks control routing admission.

The host descriptor is derived from the lock, manifest, platform state, and
sizing. Its shape is:

```json
{
  "schemaVersion": 2,
  "awsRegion": "eu-west-2",
  "releaseId": "enc-dev-cust-003-0123456789ab",
  "manifest": { "bucket": "...", "key": ".../release.json", "versionId": "...", "sha256": "..." },
  "eif": { "bucket": "...", "key": ".../oxide.eif", "sha256": "..." },
  "measurements": { "PCR0": "...", "PCR1": "...", "PCR2": "..." },
  "sourceCommit": "...",
  "bridgeContext": {
    "PORTAL_ADDRESS": "0x...",
    "L1_CHAIN_ID": "...",
    "L2_TOKEN_ADDRESS": "0x...",
    "ROLLUP_VERSION": "..."
  },
  "hostRuntimeBundle": { "bucket": "...", "key": "...", "versionId": "...", "sha256": "..." },
  "proxyBundle": { "bucket": "...", "key": "...", "versionId": "...", "sha256": "..." },
  "hostProxyPort": 3000,
  "enclaveCpuCount": 2,
  "enclaveMemoryMiB": 2048
}
```

Add a second reviewed enclave ID to `enclave_ids` to plan a second pool while
the first remains active. Remove the old ID only after its drain is complete.

The `tee-admission` launch hook defaults to `ABANDON` after an hour. A future
registrar must complete it only after attestation, L1/L2 registration, and
sealed readiness succeed; applying the host pool before that worker exists
would recycle pending instances. The `tee-drain` termination hook gives the
registry/drain worker five minutes and then continues. Use a new release ID and
separate pool for an overlapping EIF rollout. Changing an active pool's launch
template does not replace existing hosts.
