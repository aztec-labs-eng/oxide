# Public TEE artifacts

The [publication workflow](../../.github/workflows/tee-artifacts-publish.yml) promotes an existing private host release. It does not rebuild the enclave or approve a PCR0. Its public keys contain no deployment environment:

```text
tee/v1/blobs/<sha256-digest>
tee/v1/releases/<manifest-sha256-digest>.json
tee/v1/bridges/<l1-chain-id>/<lowercase-portal-address>/release.json
```

`sha256` is a JSON field and the hashing algorithm; it is not a literal path segment. The digest is the entire blob key suffix, so identical bytes have one location. The immutable manifest names download filenames, bridge context, PCR0/1/2, the EIF, host runtime, proxy bundle, L2 token contract artifact, and build evidence. The Portal document names one immutable manifest and the Keccak-256 hash of its raw PCR0. It is created once, never moved to another release.

## Destination setup

The [public registry Terraform root](../public_registry/) creates a dedicated bucket, CloudFront endpoint, and narrow publishing role **in the existing AWS account**. It is separate from the environment root, so there is one registry even if several deployment environments share or feed it. S3 public access stays blocked; CloudFront can read only `tee/v1/*`. The publisher can write and read back only that prefix. The workflow switches from the source environment's AWS role to this role after staging and verifying private bytes.

Apply this root once in the account selected for the registry. Supply `account_id`, `aws_region`, and the GitHub deployment environments allowed to publish. The account must already have the GitHub Actions OIDC provider used by the existing deployment role. Configure its S3 backend against the existing state bucket before applying; no public registry resources are applied by the publication workflow. Terraform outputs the bucket, region, account ID, publishing role ARN, and CloudFront base URL.

The backend key remains `tee/public-registry/terraform.tfstate` after moving the root to `infra/public_registry`; keep using the existing state bucket and key for an already deployed registry.

For example, with credentials for that account and an existing Terraform state bucket:

```sh
terraform -chdir=infra/public_registry init \
  -backend-config="bucket=<existing-state-bucket>" -backend-config="region=<region>"
terraform -chdir=infra/public_registry plan \
  -var="account_id=<existing-account-id>" -var="aws_region=<region>" \
  -var='source_environments=["sky-staging"]'
```

Review the plan, then apply with the same variable values. The root has no environment-specific path or DNS name. Its CloudFront output is an HTTPS `cloudfront.net` base URL.

Configure these GitHub variables for the source environment:

| Variable | Meaning |
| --- | --- |
| `AWS_DEPLOYMENT_ROLE_ARN` | Existing role that reads the private catalog and environment parameters |
| `TEE_PUBLIC_REGISTRY_ROLE_ARN` | Role that publishes to the public registry |
| `TEE_PUBLIC_REGISTRY_ACCOUNT_ID` | Account ID checked after the role switch |
| `TEE_PUBLIC_REGISTRY_BUCKET` | Public registry's private S3 origin bucket |
| `TEE_PUBLIC_REGISTRY_REGION` | Region of that bucket |
| `TEE_PUBLIC_REGISTRY_BASE_URL` | Optional public HTTPS base URL for the job summary |

The registry Terraform apply and GitHub variable configuration are prerequisites to running the workflow. The source `environment` is used to locate the private catalog and L1 RPC, but it is absent from public object identities.

## Run

Dispatch **Publish public TEE artifacts** with the source `environment` and the private `host_release_reference` JSON, for example `{"path":".../deployments/host/enc-.../<digest>.json","sha256":"<digest>"}`. The host release itself contains the pinned bridge reference; no separate bridge reference is needed.

The prepare phase checks private catalog digests, host/bridge identity, source AWS account, chain ID and genesis, Portal code and context, owner renunciation, and the approval mapping at a finalized L1 block. It scans `TEEPcr0Approved` events from the Portal deployment block through that block and rejects any different PCR0 hash. It downloads the four artifacts, checks their SHA-256 digests, measures the EIF with `nitro-cli`, and recomputes the token artifact's class ID. The publish phase checks the staged hashes again, uploads blobs before the manifest, and creates the Portal document last. A retry accepts identical objects; a different Portal document is rejected.

The main deployment workflow currently passes `renounce_owner: false`, and the existing renunciation command requires a ready fleet. The publication workflow therefore waits for an independently renounced Portal; immediate renunciation is a separate deployment-flow change. The current `boot-tee` also expects private, environment-specific catalog references. Public artifact publication does not yet provide a standalone host bootstrap or registration CLI for third-party operators.
