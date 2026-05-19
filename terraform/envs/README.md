# Bringing up a new oxide environment

Manual steps required to take a new sub-account (`staging`, `prod`, or any future env) from "doesn't exist" to "cd-dev / cd-staging / cd-prod can deploy against it". Everything else is Terraform or workflow code.

Each env directory (`dev/`, `staging/`, `prod/`) is a separate Terraform root. They share the bootstrap state bucket but apply independently.

---

## 0. Prerequisites (one-time, org-wide)

These are done once for the whole oxide product, not per env:

- AWS Organization exists; management account can mint sub-accounts.
- `terraform/bootstrap` has been applied. This provisions the S3 state bucket + DynamoDB lock table (the latter is on a deprecation track — see GK-609).
- The `aztec-labs-eng/oxide` GitHub repo exists.

If any of those aren't true, fix them first.

---

## 1. Provision the AWS sub-account

Request from the AWS Org management account owner:

- Sub-account name: `oxide-<env>` (e.g. `oxide-staging`, `oxide-prod`).
- AWS SSO group memberships for the engineers who'll operate it.

Capture the 12-digit account ID.

## 2. Configure your local AWS profile

In `~/.aws/config`:

```ini
[profile oxide-<env>]
sso_session = aztec-labs
sso_account_id = <12-digit-account-id>
sso_role_name = AdministratorAccess
region = us-east-1
```

```bash
aws sso login --profile oxide-<env>
aws sts get-caller-identity --profile oxide-<env>
```

`region = us-east-1` is non-negotiable — CloudFront ACM certs must live in that region, and the rest of the stack is pinned there.

## 3. Create the EC2 SSH key pair

The Nitro host's `key_name` argument references an EC2 key pair that must exist before `terraform apply` runs. The private half lives only on your devbox; if you lose it, the instance has to be replaced.

```bash
aws ec2 create-key-pair --key-name oxide-tee-<env> --profile oxide-<env> \
    --query KeyMaterial --output text > ~/.ssh/oxide-tee-<env>.pem \
  && chmod 600 ~/.ssh/oxide-tee-<env>.pem
```

The key pair is an emergency fallback to SSM Session Manager / Run Command; cd-* uses SSM exclusively in steady state.

## 4. Copy and adapt the env directory

```bash
cp terraform/envs/dev/{versions.tf,main.tf,outputs.tf} terraform/envs/<env>/
```

Update in the new directory:

- `versions.tf`: `key = "envs/<env>/terraform.tfstate"` in the S3 backend block.
- `main.tf`:
  - `local.account_id` → the new 12-digit account ID.
  - `local.env_name` → `<env>`.
  - `local.ec2_key_name` → `oxide-tee-<env>`.
  - The `cd-<env>` OIDC role's `subject_patterns` — pick the tag namespace that triggers this env's `cd-*.yml` (e.g. `refs/tags/staging-*`, `refs/tags/v*` for prod).
  - For prod: add the multisig-signer GitHub identities to the GHA `environment: prod` reviewers via the GitHub UI (Terraform doesn't manage GH environment reviewers).

Validate:

```bash
cd terraform/envs/<env>
terraform init
terraform plan -out plan.bin
```

Review the plan. Then:

```bash
terraform apply plan.bin
```

The first apply takes ~5 minutes. The nitro-host EC2 instance is the slow piece.

## 5. Refresh the in-repo env registry

```bash
terraform -chdir=terraform/envs/<env> output -raw env_registry_json \
  > yarn-project/scripts/src/generated/env-registry.json
git diff yarn-project/scripts/src/generated/env-registry.json
```

Commit any diff. If there's no diff, the TS env-registry already matches.

## 6. Seed Secrets Manager values

Terraform creates the secret slot; the value goes in out-of-band so private keys never touch state or plan output.

```bash
# Generate a deployer EOA (or paste an existing key).
yarn workspace @oxide/scripts deploy:gen-eth-key

# Capture the public address from the output — you need to fund it.
aws secretsmanager put-secret-value \
  --secret-id oxide/<env>/bridge-deployer-key \
  --secret-string '0x<32-byte-hex-key>' \
  --profile oxide-<env>
```

Fund the EOA on the relevant L1 (Sepolia for dev/staging, mainnet for prod). Initial top-up should cover ~40 deploys — at current Sepolia gas, ~2 ETH. For mainnet, size to your release cadence.

## 7. Verify the L2 rollup-version pin

Each env's `terraform/envs/<env>/main.tf` pins `/oxide/<env>/l2/rollup-version` in SSM. The Aztec testnet resets periodically; the pin will drift.

```bash
# Live rollup version
curl -s -X POST <aztec-node-url> \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","method":"node_getNodeInfo","id":1,"params":[]}' \
  | jq -r '.result.rollupVersion'

# SSM pin
aws ssm get-parameter --name /oxide/<env>/l2/rollup-version --profile oxide-<env> \
  | jq -r '.Parameter.Value'
```

If they differ, update SSM:

```bash
aws ssm put-parameter --name /oxide/<env>/l2/rollup-version \
  --value <live-version> --overwrite --profile oxide-<env>
```

If the Aztec **toolchain** version (`aztec-version` in the same node info response) differs from the value in `yarn-project/*/package.json` and `noir-projects/*/Nargo.toml`, that's a larger change — bump the toolchain pin everywhere in lockstep and re-test. Tracked separately.

## 8. Seed the env-registry bucket

The `update-env-registry` cd-* job expects `<env>.json` to exist in the env-registry bucket.

```bash
echo '{"entries":[],"current":null}' \
  | aws s3 cp - s3://oxide-env-registry-<env>/<env>.json \
    --content-type application/json \
    --profile oxide-<env>
```

## 9. Configure GitHub OIDC + secrets

In `aztec-labs-eng/oxide` repository Settings:

- **Environment `npm-publish`** (if not already there from another env): add required reviewers, paste an npm **Automation** token scoped to `@oxide/*` as `NPM_PUBLISH_TOKEN`.
- **For prod**: create an `environment: prod` with multisig-signer GitHub users as required reviewers. The cd-prod workflow gates the deploy step on this approval.

The OIDC roles themselves (`oxide-cd-<env>`) are minted by Terraform in step 4; no clickops needed for those.

## 10. Smoke test

```bash
# From the new env directory.
terraform output

# Confirm key resources are present:
aws ecr describe-repositories --profile oxide-<env>
aws secretsmanager describe-secret --secret-id oxide/<env>/bridge-deployer-key --profile oxide-<env>
aws ssm get-parameters-by-path --path /oxide/<env>/ --profile oxide-<env>
aws s3api head-object --bucket oxide-env-registry-<env> --key <env>.json --profile oxide-<env>
```

Then dispatch the env's `release-*.yml` against a known-good `main` SHA and watch the `cd-*.yml` run drive end-to-end.

---

## What lives where

| Thing                                                                                                                             | Lives in                         | Touched by humans?              |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------- |
| AWS sub-account                                                                                                                   | AWS Organizations                | Once, at creation               |
| EC2 key pair                                                                                                                      | EC2 (account-local)              | Once, step 3                    |
| KMS key, IAM roles, S3 buckets, ECR repos, SSM params (metadata), Secrets Manager slots, nitro-host EC2, CloudFront distributions | Terraform                        | Code change → `terraform apply` |
| Secrets Manager **values**, SSM rollup-version when testnet resets, env-registry seed JSON                                        | AWS APIs, out-of-band            | As needed                       |
| GitHub OIDC trust policy, environment reviewers, repo secrets                                                                     | GitHub repo settings + Terraform | Once per env (step 9)           |
| Code artifacts (EIF, ECR images, npm packages, env-registry deploy tuples)                                                        | cd-* workflows                   | Every release                   |

If a step in this runbook can be moved into Terraform or a workflow, it should be — file a Linear issue.
