#!/usr/bin/env bats
#
# Plan-time assertions for terraform/envs/dev/. Verifies the env wires
# every module the cd-dev pipeline depends on (account, github_oidc, ecr,
# secrets, ssm-params, env-registry-bucket, nitro-host, two static-sites).
#
# Hermetic by default — copies the env to a tmp dir, strips the s3 backend
# block + replaces the provider with skip_credentials_validation, then
# runs `terraform init` + `terraform plan` ONCE in setup_file. Per-test
# work is jq-only against the shared plan JSON so the suite finishes in
# ~30s instead of ~5min.
#
# When OXIDE_DEV_LIVE=1 is set with AWS_PROFILE=oxide, an additional test
# runs the plan against the real backend and asserts that nitro-host's
# data-source-dependent resources (EC2 instance, EIP, security group) also
# materialize. Hermetic mode can't see those because the data sources
# need a real AWS connection.

setup_file() {
  REPO="$(git rev-parse --show-toplevel)"
  export REPO
  WORK="$(mktemp -d -t oxide-dev-env.XXXXXX)"
  export WORK
  cp -r "$REPO/terraform" "$WORK/"
  ENV_DIR="$WORK/terraform/envs/dev"
  export ENV_DIR

  # Strip the s3 backend so validate doesn't need real state-backend creds.
  cat > "$ENV_DIR/versions.tf" <<'EOF'
terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}
EOF

  # Replace the provider with a credential-free variant. The existing
  # provider block sits inside main.tf so we surgically rewrite it.
  python3 - "$ENV_DIR/main.tf" <<'PYEOF'
import re, sys
path = sys.argv[1]
src = open(path).read()
src = re.sub(
    r'provider "aws" \{[^}]*default_tags \{[^}]*\}\s*\}',
    '',
    src,
    flags=re.DOTALL,
)
open(path, "w").write(src)
PYEOF
  cat > "$ENV_DIR/_provider_override.tf" <<'EOF'
provider "aws" {
  region                      = "us-east-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}
EOF

  cd "$ENV_DIR"
  terraform init -backend=false -input=false -no-color >/dev/null

  # Plan may partially fail (data sources need creds); that's fine for the
  # hermetic shape checks. The rendered plan still contains everything that
  # doesn't transitively depend on those data sources.
  terraform plan -refresh=false -input=false -no-color -out=plan.bin >/dev/null 2>&1 || true
  terraform show -json plan.bin > plan.json

  export PLANJSON="$ENV_DIR/plan.json"
}

teardown_file() {
  rm -rf "$WORK"
}

@test "terraform validate passes for the wired dev env" {
  cd "$ENV_DIR"
  run terraform validate -no-color
  [ "$status" -eq 0 ]
}

@test "configuration declares every Batch B module the cd-dev pipeline needs" {
  expected="account bridge_deployer_key dev_config ecr env_registry_bucket envs github_oidc nitro_host predicate_docs registration_ui"
  actual=$(jq -r '.configuration.root_module.module_calls | keys | sort | join(" ")' "$PLANJSON")
  [ "$actual" = "$expected" ]
}

@test "plan includes the env-level CMK + alias" {
  kms_keys=$(jq -r '[.resource_changes[] | select(.type == "aws_kms_key" and .address == "aws_kms_key.dev")] | length' "$PLANJSON")
  kms_aliases=$(jq -r '[.resource_changes[] | select(.type == "aws_kms_alias" and .change.after.name == "alias/oxide-dev")] | length' "$PLANJSON")
  [ "$kms_keys" -eq 1 ]
  [ "$kms_aliases" -eq 1 ]
}

@test "plan includes three ECR repos (oxide-tee, oxide-tee-proxy, oxide-scripts)" {
  expected="oxide-scripts oxide-tee oxide-tee-proxy"
  actual=$(jq -r '[.resource_changes[] | select(.type == "aws_ecr_repository") | .change.after.name] | sort | join(" ")' "$PLANJSON")
  [ "$actual" = "$expected" ]
}

@test "plan includes three CloudFront distributions (env-registry + 2 static-sites)" {
  count=$(jq -r '[.resource_changes[] | select(.type == "aws_cloudfront_distribution")] | length' "$PLANJSON")
  [ "$count" -eq 3 ]
}

@test "plan includes the bridge-deployer-key secret slot" {
  jq -e '
    [.resource_changes[]
      | select(.type == "aws_secretsmanager_secret")
      | .change.after.name]
    | index("oxide/dev/bridge-deployer-key") != null
  ' "$PLANJSON"
}

@test "plan includes the six SSM parameters for L1 + L2 config" {
  # The Aztec-specific params (rollup-version, sponsored-fpc-address,
  # aztec-version) are what makes the cd-dev workflow able to deploy to
  # the right testnet without baking the values into source.
  expected="/oxide/dev/l1/chain-id /oxide/dev/l1/rpc-url /oxide/dev/l2/aztec-node-url /oxide/dev/l2/aztec-version /oxide/dev/l2/rollup-version /oxide/dev/l2/sponsored-fpc-address"
  actual=$(jq -r '[.resource_changes[] | select(.type == "aws_ssm_parameter") | .change.after.name] | sort | join(" ")' "$PLANJSON")
  [ "$actual" = "$expected" ]
}

@test "plan includes the cd-dev OIDC role" {
  jq -e '
    [.resource_changes[]
      | select(.type == "aws_iam_role")
      | .change.after.name]
    | index("oxide-cd-dev") != null
  ' "$PLANJSON"
}

@test "cd-dev role trust policy is scoped to dev-* tag pushes only" {
  # The rendered trust policy is unknown at plan time because the OIDC
  # provider ARN is computed. The literal subject_patterns live in the
  # configuration tree — that's where regression-grade checking happens.
  jq -e '
    .configuration.root_module.module_calls.github_oidc.expressions.roles.constant_value["cd-dev"].subject_patterns
    | any(. == "repo:aztec-labs-eng/oxide:ref:refs/tags/dev-*")
  ' "$PLANJSON"
}

@test "env-registry bucket name matches the OPA whitelist pattern" {
  jq -e '
    [.resource_changes[]
      | select(.type == "aws_s3_bucket")
      | .change.after.bucket]
    | index("oxide-env-registry-dev") != null
  ' "$PLANJSON"
}

@test "live plan (OXIDE_DEV_LIVE=1) materializes nitro-host EC2 + SG + EIP" {
  if [ "${OXIDE_DEV_LIVE:-0}" != "1" ]; then
    skip "Set OXIDE_DEV_LIVE=1 with AWS_PROFILE=oxide to enable; nitro-host needs real VPC/AMI data sources."
  fi
  cd "$REPO/terraform/envs/dev"
  terraform init -input=false -no-color >/dev/null
  terraform plan -input=false -no-color -out=plan.bin >/dev/null
  terraform show -json plan.bin > plan.json

  jq -e '
    [.resource_changes[] | .type] | unique
    | (index("aws_instance") != null)
      and (index("aws_security_group") != null)
      and (index("aws_eip") != null)
  ' plan.json
  rm -f plan.bin plan.json
}
