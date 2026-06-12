# oxide-infra account bootstrap

# =============================================================================
#  Locals
# =============================================================================

locals {
  # Fully-qualified repo slug.
  oxide_repo_full = "${var.github_owner}/${var.oxide_repo}"

  # Dedicated state-backend names. The `oxide-infra-` prefix keeps this repo's
  # state isolated from the legacy `oxide-tfstate-*` bucket during migration.
  state_bucket_name = var.state_bucket_name != "" ? var.state_bucket_name : "oxide-infra-tfstate-${var.account_id}"

  # Suffix for resources whose names are otherwise account-global (ECR repos, the deploy role). The
  # account-owner env keeps the bare names it already applied; a co-resident env gets a `-<env>`
  # suffix so its copies don't collide. Resources already keyed on env_name (KMS alias, buckets, SSM,
  # host role) carry their own env in the name and don't use this.
  name_suffix = var.manage_account_globals ? "" : "-${var.env_name}"

  # Naming.
  host_name       = "tee-${var.env_name}" # → oxide-tee-<env>-host
  app_kms_alias   = "alias/oxide-${var.env_name}"
  ssm_path_prefix = "/oxide/${var.env_name}"
  secrets_prefix  = "oxide/${var.env_name}"

  # ARN of the GitHub OIDC provider this account's deploy/ci roles trust. The owner env creates the
  # provider; a co-resident env reads the existing one.
  oidc_provider_arn = var.manage_account_globals ? module.github_oidc[0].provider_arn : data.aws_iam_openid_connect_provider.github[0].arn

  # ECR repository names. Account-global, so they carry the env suffix for a co-resident env (the
  # owner env keeps the bare names). The owner env's lanes push the EIF wrapper + proxy here.
  ecr_tee_repo       = "oxide-tee${local.name_suffix}"
  ecr_tee_proxy_repo = "oxide-tee-proxy${local.name_suffix}"

  # Shared L1 chain id per env: prod = Ethereum mainnet, mitch = local anvil for the migration
  # harness, every other env = Sepolia.
  l1_chain_id = var.env_name == "prod" ? "1" : (var.env_name == "mitch" ? "31337" : "11155111")

  # The scoped deploy role's ARN is constructable from account + name, so the
  # buckets and secrets can reference it as a writer/reader without a dependency
  # cycle (the deploy-role module creates the actual role).
  deploy_role_arn = "arn:aws:iam::${var.account_id}:role/oxide-deploy${local.name_suffix}"

  # ---------- GitHub OIDC subjects ----------
  #
  # There is deliberately no Admin OIDC role: the bootstrap is applied by hand
  # (SSO Admin) because it mutates IAM, and a standing GitHub-assumable
  # AdministratorAccess role is the exact blast radius this design removes. CI
  # only ever plans (read-only), via ci-readonly.

  # The oxide repo's per-version deploy workflow references the `<env>` GitHub
  # Environment, which mints this sub for any triggering ref — what lets a deploy
  # run from a version branch.
  deploy_subjects = [
    "repo:${local.oxide_repo_full}:environment:${var.env_name}",
  ]

  # Plan-only infra CI (.github/workflows/infra-bootstrap.yml): PR validation,
  # plus dispatch-from-main for a manual plan. A dispatch from a feature branch
  # presents a ref sub that won't match — open a PR for those.
  ci_subjects = [
    "repo:${local.oxide_repo_full}:pull_request",
    "repo:${local.oxide_repo_full}:ref:refs/heads/main",
  ]
}

# =============================================================================
#  Account baseline
# =============================================================================
#
# Default EBS encryption + S3 account-level public-access block, plus the shared
# default-tag set every resource inherits.

module "account" {
  source          = "../modules/oxide-account"
  account_id      = var.account_id
  env_name        = var.env_name
  region          = var.region
  manage_baseline = var.manage_account_globals
}

# =============================================================================
#  Terraform state backend
# =============================================================================
#
# Dedicated Terraform state backend for oxide-infra: S3 bucket + DynamoDB lock
# table + a KMS key for state-object encryption. This root creates the bucket it
# (eventually) stores its own state in — hence the local-first-then-migrate dance
# in README.md.
#
# Names carry the `oxide-infra-` prefix so this state never collides with the
# legacy `oxide-tfstate-*` bucket the oxide repo still uses during migration.
# Keep these in sync with backend.s3.tf.disabled.

# ---------- KMS key for state encryption ----------

data "aws_iam_policy_document" "tfstate_kms" {
  # checkov:skip=CKV_AWS_109:KMS key policies must grant kms:* to :root so IAM-based delegation works (AWS-documented pattern). Trust is bounded by the account boundary.
  # checkov:skip=CKV_AWS_111:Same as CKV_AWS_109 — the kms:* on :root is the canonical KMS key-policy idiom.
  # checkov:skip=CKV_AWS_356:resources="*" is required because the key policy is attached to the key itself.
  statement {
    sid     = "RootAdmin"
    actions = ["kms:*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.account_id}:root"]
    }
    resources = ["*"]
  }
}

# The state backend (KMS key, S3 bucket, DynamoDB lock table) is one account-global singleton, owned
# by the env that manages this account's shared infrastructure. A co-resident env in the same account
# reuses the existing backend and skips these.
resource "aws_kms_key" "tfstate" {
  count                   = var.manage_account_globals ? 1 : 0
  description             = "Encrypts oxide-infra Terraform state."
  deletion_window_in_days = 30
  enable_key_rotation     = true
  policy                  = data.aws_iam_policy_document.tfstate_kms.json
}

resource "aws_kms_alias" "tfstate" {
  count         = var.manage_account_globals ? 1 : 0
  name          = var.state_kms_alias
  target_key_id = aws_kms_key.tfstate[0].key_id
}

# ---------- S3 state bucket ----------

# tfsec:ignore:aws-s3-enable-bucket-logging Access logging on the state bucket would require a second log-destination bucket which itself would need logging — turtles all the way down. CloudTrail data events cover S3 access for forensics; this bucket is logging-free by design.
resource "aws_s3_bucket" "tfstate" {
  count  = var.manage_account_globals ? 1 : 0
  bucket = local.state_bucket_name

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "tfstate" {
  count  = var.manage_account_globals ? 1 : 0
  bucket = aws_s3_bucket.tfstate[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "tfstate" {
  count  = var.manage_account_globals ? 1 : 0
  bucket = aws_s3_bucket.tfstate[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.tfstate[0].arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "tfstate" {
  count                   = var.manage_account_globals ? 1 : 0
  bucket                  = aws_s3_bucket.tfstate[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "tfstate" {
  count  = var.manage_account_globals ? 1 : 0
  bucket = aws_s3_bucket.tfstate[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# ---------- DynamoDB lock table ----------

resource "aws_dynamodb_table" "tfstate_locks" {
  count = var.manage_account_globals ? 1 : 0
  # checkov:skip=CKV_AWS_119:Lock table holds ephemeral lock-id markers, not data. Default AWS-owned key encryption is sufficient.
  name         = var.lock_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# =============================================================================
#  App KMS key
# =============================================================================
#
# App-level customer-managed KMS key. Distinct from the tfstate key. Encrypts:
#   - env-registry + static-site S3 buckets
#   - ECR repos (CMK upgrade from the default alias/aws/ecr)
#   - Secrets Manager secrets
#   - the TEE host root EBS volume

resource "aws_kms_key" "app" {
  description             = "Customer-managed KMS key for oxide ${var.env_name} workloads (S3, ECR, Secrets Manager, EBS)."
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "app" {
  name          = local.app_kms_alias
  target_key_id = aws_kms_key.app.key_id
}

# CloudFront serves the static-site + env-registry objects, which are SSE-KMS
# encrypted under this key. Its OAC reaches S3 as the cloudfront.amazonaws.com
# service principal, which the default root-only key policy doesn't cover — so
# every KMS-encrypted object would 403 at the edge. Grant Decrypt to CloudFront,
# scoped by SourceArn to exactly the distributions fronting this key's buckets.
# Attached as a standalone key policy so it can reference the distribution ARNs
# without a create cycle (key → buckets/distributions → this policy). The root
# statement is retained — dropping it would lock IAM-based access (ECR, Secrets
# Manager, the writer roles) out of the key.
data "aws_iam_policy_document" "app_kms" {
  # checkov:skip=CKV_AWS_109:KMS key policies must grant kms:* to :root so IAM-based delegation works (AWS-documented pattern). Trust is bounded by the account boundary.
  # checkov:skip=CKV_AWS_111:Same as CKV_AWS_109 — the kms:* on :root is the canonical KMS key-policy idiom.
  # checkov:skip=CKV_AWS_356:KMS key-policy statements attach to the key itself, so resources="*" means "this key"; the CloudFront grant is additionally scoped by an aws:SourceArn condition.
  statement {
    sid       = "EnableIAMUserPermissions"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.account_id}:root"]
    }
  }

  statement {
    sid       = "AllowCloudFrontDecrypt"
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values = [
        module.registration_ui.cloudfront_distribution_arn,
        module.env_registry_bucket.cloudfront_distribution_arn,
      ]
    }
  }
}

resource "aws_kms_key_policy" "app" {
  key_id = aws_kms_key.app.key_id
  policy = data.aws_iam_policy_document.app_kms.json
}

# =============================================================================
#  GitHub OIDC provider + plan-only CI role
# =============================================================================
#
# GitHub OIDC provider + the PR plan-only read role. There is no Admin OIDC
# role: the bootstrap is applied by hand (SSO Admin) — see README. The provider
# itself is created here (for the env that owns this account's globals) because
# the scoped deploy role (deploy_role below) and this ci-readonly role both trust
# it. A co-resident env reads the existing provider instead (see local.oidc_provider_arn).

module "github_oidc" {
  count        = var.manage_account_globals ? 1 : 0
  source       = "../modules/github-oidc"
  account_id   = var.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo

  roles = {
    # ci-readonly: read-only access for the plan-only infra CI
    # (fmt/validate/plan). Gets kms:Decrypt on the state key via a standalone
    # policy (see "CI state access" below) so `terraform plan` can read the
    # SSE-KMS state. It can never apply — apply is a hand-run local operation.
    "ci-readonly" = {
      description      = "Read-only access for plan-only infra CI."
      subject_patterns = local.ci_subjects
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/ReadOnlyAccess",
      ]
    }
  }
}

# Co-resident env: resolve the OIDC provider the owner env already created.
data "aws_iam_openid_connect_provider" "github" {
  count = var.manage_account_globals ? 0 : 1
  url   = "https://token.actions.githubusercontent.com"
}

# =============================================================================
#  CI state access
# =============================================================================
#
# AWS's managed ReadOnlyAccess intentionally omits kms:Decrypt (a data-plane
# action), so `terraform plan` against the SSE-KMS state bucket fails for the
# ci-readonly role without this. KMS evaluates permissions against the key ARN,
# so scope to the state key created in this same root.

# Owner-env-only: the ci-readonly role and the state key both belong to the env that manages this
# account's globals.
data "aws_iam_policy_document" "tfstate_decrypt" {
  count = var.manage_account_globals ? 1 : 0
  statement {
    sid       = "DecryptTfstate"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [aws_kms_key.tfstate[0].arn]
  }
}

resource "aws_iam_role_policy" "ci_readonly_tfstate_decrypt" {
  count  = var.manage_account_globals ? 1 : 0
  name   = "tfstate-decrypt"
  role   = "oxide-ci-readonly"
  policy = data.aws_iam_policy_document.tfstate_decrypt[0].json
  # Role is created by module.github_oidc; depend on it so this doesn't attach
  # before the role exists.
  depends_on = [module.github_oidc]
}

# =============================================================================
#  ECR
# =============================================================================
#
# Shared container registries. Version-independent: every lane pushes its
# oxide-tee EIF wrapper + tee-proxy images here (immutable tags carry the PCR0 /
# version suffix).

module "ecr" {
  source = "../modules/oxide-ecr"

  # Tag values disallow most punctuation (allowed: letters / digits / spaces /
  # + - = . _ : / @). The module copies `description` into oxide:purpose, so
  # stick to plain ASCII.
  repositories = {
    (local.ecr_tee_repo) = {
      description = "Nitro EIF wrapper image. PCR0 appears in the tag suffix."
    }
    (local.ecr_tee_proxy_repo) = {
      description = "HTTP-to-VSOCK proxy bundle image."
    }
  }

  kms_key_arn = aws_kms_key.app.arn
}

# =============================================================================
#  Env-registry bucket
# =============================================================================
#
# Env-registry bucket + CloudFront. Hosts `<env>.json` — the lane→addresses map
# the upstream app resolves. The scoped deploy role (constructed ARN) is the
# writer; writes are gated on SSE-KMS.

module "env_registry_bucket" {
  source          = "../modules/env-registry-bucket"
  env             = var.env_name
  bucket_name     = "oxide-env-registry-${var.env_name}"
  kms_key_arn     = aws_kms_key.app.arn
  writer_role_arn = local.deploy_role_arn
}

# =============================================================================
#  Static sites
# =============================================================================
#
# Static site: registration UI. Aliases + ACM cert are deliberately unset until a
# root-domain decision lands; it serves from its auto-generated *.cloudfront.net
# domain for now. The scoped deploy role (constructed ARN) syncs it.

module "registration_ui" {
  source          = "../modules/static-site"
  env             = var.env_name
  purpose         = "registration-ui"
  bucket_name     = "oxide-registration-ui-${var.env_name}"
  kms_key_arn     = aws_kms_key.app.arn
  writer_role_arn = local.deploy_role_arn
}

# =============================================================================
#  Secrets
# =============================================================================
#
# Secret slots. Values are seeded out-of-band (`aws secretsmanager
# put-secret-value`) so key material never lands in state or plan output. The
# scoped deploy role (constructed ARN) is the only allowed reader.

module "bridge_deployer_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/bridge-deployer-key"
  description = "L1 deployer EOA private key. 32-byte hex. Funded on the env's L1. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = aws_kms_key.app.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

# L1 RPC URL carries a provider API key, so it lives in Secrets Manager rather
# than plaintext SSM. A single-node provider (e.g. Alchemy) is required, not a
# load-balanced endpoint: load-balanced replicas serve a just-staged attestation
# hash as still-unstaged on the next pre-flight read, reverting the on-chain
# attestation verify during enclave registration.
module "l1_rpc_url" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/l1-rpc-url"
  description = "L1 JSON-RPC endpoint URL incl. provider API key. Single-node provider (not load-balanced). Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = aws_kms_key.app.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

# Etherscan V2 API key (one key authorizes every chain). Both L1 deploys verify
# their contracts' source on the block explorer at broadcast time: the shared L1
# deploy verifies the token + cert manager + validator; the per-version deploy
# verifies the portal + escape-door verifiers. Stored per-env
# so the deploy role's read stays scoped to oxide/<env>/*.
module "etherscan_api_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/etherscan-api-key"
  description = "Etherscan V2 API key. One key across all chains. Authorizes block-explorer source verification of deployed L1 contracts. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = aws_kms_key.app.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

# =============================================================================
#  TEE host substrate
# =============================================================================
#
# TEE host substrate: launch template + security group + host role/instance
# profile. No running instance — the per-version deploy launches one host
# per version from this template. Root EBS volume is encrypted with the app CMK.

module "tee_host" {
  source                 = "../modules/tee-host-template"
  name                   = local.host_name
  key_name               = var.ec2_key_name
  instance_type          = "c5.xlarge"
  root_volume_kms_key_id = aws_kms_key.app.arn
}

# =============================================================================
#  Scoped deploy role
# =============================================================================
#
# The scoped per-version deploy role + its permissions boundary. Assumed by
# the oxide repo's per-version deploy workflow via GitHub OIDC. No IAM-write, no
# terraform-admin — see modules/deploy-role.
#
# Its role name (oxide-deploy, or oxide-deploy-<env> for a co-resident env) is also referenced as a
# constructed ARN by the buckets (writer) and secrets (reader); that string is local.deploy_role_arn,
# which must stay in sync with this module's `name`.

module "deploy_role" {
  source            = "../modules/deploy-role"
  name              = "deploy${local.name_suffix}"
  description       = "Scoped per-version deploy role for ${var.env_name}. No IAM-write, no terraform-admin."
  account_id        = var.account_id
  region            = var.region
  oidc_provider_arn = local.oidc_provider_arn
  subject_patterns  = local.deploy_subjects

  ssm_path_prefix     = local.ssm_path_prefix
  secrets_name_prefix = local.secrets_prefix

  ecr_repository_arns = values(module.ecr.repository_arns)

  registry_bucket_arn = module.env_registry_bucket.bucket_arn
  static_site_bucket_arns = [
    module.registration_ui.bucket_arn,
  ]
  cloudfront_distribution_arns = [
    module.env_registry_bucket.cloudfront_distribution_arn,
    module.registration_ui.cloudfront_distribution_arn,
  ]

  host_role_arn       = module.tee_host.host_role_arn
  launch_template_arn = module.tee_host.launch_template_arn
  kms_key_arn         = aws_kms_key.app.arn
}

# Guard the deploy-role-arn / module-name coupling: if someone renames the
# module's role, this fails at plan time instead of silently breaking the bucket
# and secret policies that trust the constructed ARN.
check "deploy_role_arn_matches" {
  assert {
    condition     = module.deploy_role.role_arn == local.deploy_role_arn
    error_message = "local.deploy_role_arn (${local.deploy_role_arn}) != module.deploy_role.role_arn (${module.deploy_role.role_arn}). Keep the constructed ARN in sync with the deploy-role module name."
  }
}

# =============================================================================
#  Shared SSM handles
# =============================================================================
#
# Shared, version-independent handles written to SSM so the per-version deploy
# can resolve them at runtime — the one-way cross-boundary contract (version
# reads shared). These are the durable account/env handles only.
#
# Runtime-owned params are intentionally NOT managed here:
#   - The shared L1 deploy writes /oxide/<env>/l1/{test-token-address,
#     cert-manager,nitro-validator}.
#   - The per-version deploy seeds per-lane /oxide/<env>/lanes/<lane>/{rollup-version,
#     aztec-node-url,aztec-wiring} and writes outputs /oxide/<env>/lanes/<lane>/{portal,
#     l2-token,pcr0,verifiers,enclave-url}.
# Terraform managing those would fight the deploy role's put-parameter writes.

module "shared_config" {
  source = "../modules/ssm-params"
  env    = var.env_name

  parameters = {
    "l1/chain-id" = {
      description = "L1 chain ID for this env (e.g. 11155111 = Sepolia, 31337 = local anvil). Shared across lanes."
      value       = local.l1_chain_id
    }

    "shared/kms-key-arn" = {
      description = "App CMK ARN. Used for SSE-KMS S3 writes, Secrets reads, ECR/EBS encryption."
      value       = aws_kms_key.app.arn
    }
    "shared/kms-alias" = {
      description = "App CMK alias."
      value       = aws_kms_alias.app.name
    }

    "shared/ecr/oxide-tee-uri" = {
      description = "ECR repo URI for the oxide-tee EIF wrapper image."
      value       = module.ecr.repository_urls[local.ecr_tee_repo]
    }
    "shared/ecr/oxide-tee-proxy-uri" = {
      description = "ECR repo URI for the oxide-tee-proxy bundle image."
      value       = module.ecr.repository_urls[local.ecr_tee_proxy_repo]
    }

    "shared/env-registry-bucket" = {
      description = "S3 bucket hosting <env>.json behind CloudFront."
      value       = module.env_registry_bucket.bucket_id
    }
    "shared/env-registry-cloudfront-id" = {
      description = "CloudFront distribution fronting the env-registry bucket. Invalidate after writing <env>.json."
      value       = module.env_registry_bucket.cloudfront_distribution_id
    }
    "shared/registration-ui-bucket" = {
      description = "S3 bucket for the registration UI static site."
      value       = module.registration_ui.bucket_id
    }
    "shared/registration-ui-cloudfront-id" = {
      description = "CloudFront distribution fronting the registration UI."
      value       = module.registration_ui.cloudfront_distribution_id
    }

    "shared/host/launch-template-id" = {
      description = "TEE host launch template ID. The per-version deploy's RunInstances launches one host per version from this."
      value       = module.tee_host.launch_template_id
    }
    "shared/host/security-group-id" = {
      description = "Security group for launched TEE hosts."
      value       = module.tee_host.security_group_id
    }
    "shared/host/instance-profile-arn" = {
      description = "Instance profile the per-version deploy passes at RunInstances time."
      value       = module.tee_host.instance_profile_arn
    }
    "shared/host/role-arn" = {
      description = "EC2 host role ARN. The deploy role's iam:PassRole is scoped to this."
      value       = module.tee_host.host_role_arn
    }

    "shared/deploy-role-arn" = {
      description = "Scoped per-version deploy role ARN. The oxide repo's per-version deploy workflow assumes this."
      value       = local.deploy_role_arn
    }
  }
}
