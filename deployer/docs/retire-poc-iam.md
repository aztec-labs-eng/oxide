# Retire POC GitHub access

This procedure removes the three legacy roles that trust `aztec-labs-eng/poc`. Run it from the merged `main` checkout with operator SSO credentials. It keeps the public artifacts and environment infrastructure.

| Profile | State bucket | State key | Role |
| --- | --- | --- | --- |
| `zkmoney-staging` | `oxide-tfstate-sky-staging` | `oxide/root/terraform.tfstate` | `oxidepoc-ci-sky-staging` |
| `zkmoney-prod` | `oxide-tfstate-sky-prod` | `oxide/root/terraform.tfstate` | `oxidepoc-ci-sky-prod` |
| `zkmoney-dev` | `oxidepoc-tfstate-dev` | `tee/public-registry/terraform.tfstate` | `oxidepoc-tee-public-publisher` |

The retained roles trust only `aztec-labs-eng/oxide`, repository ID `1206893493`. Keep `oxidepoc-ci-dev`: the Oxide `dev` environment uses that role. A role's name does not identify its trusted repository.

The historical states have other differences from current `main`. Use the scoped plans below for this retirement. Do not apply an unscoped plan as part of this procedure. The `moved` blocks preserve existing roles when their profile or registry keeps them enabled.

## CI deployment roles

Complete staging first. Then repeat this section with `environment=sky-prod` and `profile=zkmoney-prod`.

```sh
umask 077
environment=sky-staging
profile=zkmoney-staging
plan_dir="$(pwd)/.context/poc-iam-retirement"
mkdir -p "$plan_dir"
export AWS_PROFILE="$profile"
export TF_DATA_DIR="$plan_dir/$environment-data"

aws sts get-caller-identity
aws s3 cp "s3://oxide-tfstate-$environment/oxide/root/terraform.tfstate" \
  "$plan_dir/$environment.tfstate" --only-show-errors

terraform -chdir=infra/root init -reconfigure -lockfile=readonly \
  -backend-config="bucket=oxide-tfstate-$environment" \
  -backend-config="key=oxide/root/terraform.tfstate" \
  -backend-config="region=eu-west-2"
terraform -chdir=infra/root plan -input=false -var="environment=$environment" \
  -target=aws_iam_role.ci \
  -target=aws_iam_role_policy_attachment.ci_deployment \
  -out="$plan_dir/$environment.tfplan"
terraform -chdir=infra/root show -json "$plan_dir/$environment.tfplan" \
  > "$plan_dir/$environment.plan.json"
```

Review the plan. It must delete only the environment's legacy role and its `AdministratorAccess` attachment. It must not add, update, or replace any infrastructure. Check the exact resources:

```sh
jq '[.resource_changes[]? | select(.change.actions != ["no-op"] and .change.actions != ["read"]) |
  {address, actions: .change.actions, name: .change.before.name, role: .change.before.role}]' \
  "$plan_dir/$environment.plan.json"
```

Apply that reviewed plan, then repeat for production:

```sh
terraform -chdir=infra/root apply "$plan_dir/$environment.tfplan"
```

## Public registry publisher

The committed variable file preserves the legacy resource prefix and disables its publisher. Use it for all subsequent operations on this registry.

```sh
export AWS_PROFILE=zkmoney-dev
export TF_DATA_DIR="$plan_dir/public-registry-data"

aws sts get-caller-identity
aws s3 cp s3://oxidepoc-tfstate-dev/tee/public-registry/terraform.tfstate \
  "$plan_dir/public-registry.tfstate" --only-show-errors

terraform -chdir=infra/public_registry init -reconfigure -lockfile=readonly \
  -backend-config="bucket=oxidepoc-tfstate-dev" \
  -backend-config="key=tee/public-registry/terraform.tfstate" \
  -backend-config="region=eu-west-2"
terraform -chdir=infra/public_registry plan -input=false \
  -var-file=retired-zkmoney-dev.tfvars \
  -target=aws_iam_role.publisher \
  -target=aws_iam_role_policy.publisher \
  -out="$plan_dir/public-registry.tfplan"
terraform -chdir=infra/public_registry show -json "$plan_dir/public-registry.tfplan" \
  > "$plan_dir/public-registry.plan.json"
```

Review the plan. It must delete only `oxidepoc-tee-public-publisher` and its `tee-public-objects` inline policy. The S3 bucket, CloudFront distribution, origin access control, and bucket policy must remain unchanged. After review:

```sh
terraform -chdir=infra/public_registry apply "$plan_dir/public-registry.tfplan"
```

## Verify

Check all role trust policies in the three accounts for the POC subject prefix, the immutable POC subject prefix, and repository ID `1398580427`. Confirm that the three retired roles are absent and the retained Oxide roles keep their existing identities and Oxide-only trust. Keep the shared GitHub OIDC providers.

Apply the same retirement configuration to `next` before a later apply from that branch. After the AWS checks pass, delete the POC repository.
