locals {
  account_id = "694559095512"
  env_name   = "dev"
  region     = "us-east-1"

  # The cd-dev role's ARN is constructable from account + name, so consumer
  # modules can validate the ARN at plan time even though aws_iam_role.arn
  # is technically computed until apply.
  cd_dev_role_arn = "arn:aws:iam::${local.account_id}:role/oxide-cd-dev"

  # Pin the existing dev TEE host EC2 key pair. Created out-of-band:
  #   aws ec2 create-key-pair --key-name oxide-tee-dev --query KeyMaterial \
  #     --output text > ~/.ssh/oxide-tee-dev.pem && chmod 600 ~/.ssh/oxide-tee-dev.pem
  # If this name ever changes, the nitro-host instance forces replacement.
  ec2_key_name = "oxide-tee-dev"
}

provider "aws" {
  region              = local.region
  allowed_account_ids = [local.account_id]
  default_tags {
    tags = module.account.default_tags
  }
}

# ---------- Account baseline + OIDC roles ----------

module "account" {
  source     = "../../modules/oxide-account"
  account_id = local.account_id
  env_name   = local.env_name
  region     = local.region
}

module "github_oidc" {
  source     = "../../modules/github-oidc"
  account_id = local.account_id

  roles = {
    "ci-readonly-dev" = {
      description      = "Read-only access to the dev account from PR validation jobs."
      subject_patterns = ["repo:aztec-labs-eng/oxide:pull_request"]
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/ReadOnlyAccess",
      ]
    }

    # cd-infra-dev: the role cd-dev.yml's terraform-apply job assumes. It owns
    # the whole `terraform/envs/dev` config, which includes IAM resources — the
    # OIDC provider, these very roles, and the nitro-host instance role. Reading
    # and writing those is exactly what PowerUserAccess (cd-dev) is denied, so
    # the apply runs under AdministratorAccess here. Keeping infra apply on a
    # distinct role preserves the cd-dev invariant that the app-deploy role can
    # never mint a role.
    #
    # Two trusted subjects, mirroring cd-dev:
    #   - environment:dev      — the live path. terraform-apply references the
    #     `dev` GitHub Environment, so its OIDC token carries sub
    #     `repo:.../oxide:environment:dev` for BOTH triggers (tag push and
    #     `gh workflow run cd-dev.yml --ref <branch>`). This is what the job
    #     actually presents.
    #   - ref:refs/heads/main  — reserved for a future merge-to-main infra
    #     pipeline; no workflow assumes it via this subject today.
    "cd-infra-dev" = {
      description = "cd-dev.yml terraform-apply role. AdministratorAccess; owns dev infra incl. IAM."
      subject_patterns = [
        "repo:aztec-labs-eng/oxide:environment:dev",
        "repo:aztec-labs-eng/oxide:ref:refs/heads/main",
      ]
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/AdministratorAccess",
      ]
    }

    # cd-dev: the role cd-dev.yml assumes to deploy the dev env. Scope is
    # intentionally broad (PowerUserAccess) for v1 — the role needs to talk
    # to ECR, S3, SSM, Secrets Manager, CloudFront, and EC2 SSM Run Command.
    # PowerUserAccess covers all of those while excluding IAM management
    # (cd-dev should never mint a role). A future tightening to a custom
    # least-privilege policy is tracked separately.
    #
    # Two trusted subjects, on purpose:
    #   - ref:refs/tags/dev-*  — the legacy tag-push path (release-dev.yml
    #     mints a dev-* tag, the push triggers cd-dev). Jobs that don't
    #     reference a GitHub Environment present this ref-scoped sub.
    #   - environment:dev      — the on-demand path. cd-dev's AWS jobs
    #     reference `environment: dev`, which makes GitHub mint the OIDC
    #     token with sub `repo:.../oxide:environment:dev` REGARDLESS of the
    #     triggering ref. This binds AWS deploy capability to the `dev`
    #     GitHub Environment gate rather than to a tag-naming convention,
    #     and is what lets `gh workflow run cd-dev.yml --ref <any-branch>`
    #     deploy. Both are kept during the transition; the tag pattern is
    #     dropped once dispatch is the only path (GK-632 follow-up).
    "cd-dev" = {
      description = "cd-dev.yml deploy role. PowerUserAccess; excludes IAM."
      subject_patterns = [
        "repo:aztec-labs-eng/oxide:ref:refs/tags/dev-*",
        "repo:aztec-labs-eng/oxide:environment:dev",
      ]
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/PowerUserAccess",
      ]
    }
  }
}

# Grant the PR-time readonly role just enough to refresh state. AWS's managed
# ReadOnlyAccess policy intentionally omits `kms:Decrypt` (it's a data-plane
# action), so `terraform plan` against an SSE-KMS state bucket fails without
# this. KMS evaluates IAM permissions against the *key* ARN, never the alias
# ARN, so the resource must be the key ARN — resolve it from the alias (created
# in terraform/bootstrap) rather than pinning a raw key ID. The data source
# runs at plan time under the same credentials and stays correct across alias
# re-points. Attached as a standalone aws_iam_role_policy rather than inline in
# the github_oidc module.
data "aws_kms_alias" "tfstate" {
  name = "alias/oxide-tfstate"
}

data "aws_iam_policy_document" "tfstate_decrypt" {
  statement {
    sid       = "DecryptTfstate"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [data.aws_kms_alias.tfstate.target_key_arn]
  }
}

resource "aws_iam_role_policy" "ci_readonly_dev_tfstate_decrypt" {
  name   = "tfstate-decrypt"
  role   = "oxide-ci-readonly-dev"
  policy = data.aws_iam_policy_document.tfstate_decrypt.json
  # Role is created by module.github_oidc; depend on the module so the
  # policy doesn't try to attach before the role exists.
  depends_on = [module.github_oidc]
}

# ---------- Env registry (the static registry-of-deployments JSON) ----------
#
# Static config file emitted alongside the workspace types; consumed by the
# TS scripts via codegen. Not the same thing as the env-registry-bucket
# below (which hosts the dev.json that cd-dev appends to per-tag).

module "envs" {
  source = "../../modules/env-registry"

  envs = {
    local = {
      account_id = "local"
      aws_region = "us-east-1"
      l1         = { chain_id = 31337 }
      l2         = { chain_id = 31337 }
    }
    dev = {
      account_id = local.account_id
      aws_region = local.region
      l1         = { chain_id = 11155111 }
      l2         = { chain_id = 11155111 }
    }
    staging = {
      account_id = "TBD"
      aws_region = "us-east-1"
      l1         = { chain_id = 11155111 }
      l2         = { chain_id = 11155111 }
    }
    prod = {
      account_id = "TBD"
      aws_region = "us-east-1"
      l1         = { chain_id = 1 }
      l2         = { chain_id = 1 }
    }
  }
}

# ---------- KMS key for app-level encryption ----------
#
# Distinct from terraform/bootstrap's tfstate KMS key. This one encrypts:
#   - env-registry S3 bucket
#   - static-site S3 buckets
#   - ECR repos (CMK upgrade from the default alias/aws/ecr)
#   - Secrets Manager secrets

resource "aws_kms_key" "dev" {
  description             = "Customer-managed KMS key for oxide dev workloads (S3, ECR, Secrets Manager)."
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "dev" {
  name          = "alias/oxide-dev"
  target_key_id = aws_kms_key.dev.key_id
}

# CloudFront serves the static-site + env-registry objects, which are SSE-KMS encrypted under this
# key. Its OAC reaches S3 as the `cloudfront.amazonaws.com` service principal, which the default
# root-only key policy doesn't cover — so every KMS-encrypted object 403s at the edge. Grant
# Decrypt to CloudFront, scoped by SourceArn to exactly the distributions fronting this key's
# buckets. Attached as a standalone aws_kms_key_policy (not inline on the key) so it can reference
# the distribution ARNs without a create cycle: key → buckets/distributions → this policy. The root
# statement is retained — dropping it would lock IAM-based access (ECR, Secrets Manager, the writer
# roles) out of the key.
data "aws_iam_policy_document" "dev_kms" {
  # checkov:skip=CKV_AWS_109:KMS key policies must grant kms:* to :root so IAM-based delegation works (AWS-documented pattern). Trust is bounded by the account boundary.
  # checkov:skip=CKV_AWS_111:Same as CKV_AWS_109 — the kms:* on :root is the canonical KMS key-policy idiom.
  # checkov:skip=CKV_AWS_356:KMS key-policy statements attach to the key itself, so resources="*" means "this key"; the CloudFront grant is additionally scoped by an aws:SourceArn condition.
  statement {
    sid       = "EnableIAMUserPermissions"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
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
        module.predicate_docs.cloudfront_distribution_arn,
        module.env_registry_bucket.cloudfront_distribution_arn,
      ]
    }
  }
}

resource "aws_kms_key_policy" "dev" {
  key_id = aws_kms_key.dev.key_id
  policy = data.aws_iam_policy_document.dev_kms.json
}

# ---------- Container image registries ----------

module "ecr" {
  source = "../../modules/oxide-ecr"

  # AWS resource tag values disallow most punctuation. Allowed set: letters
  # (Unicode) / digits / spaces / + - = . _ : / @. The oxide-ecr module
  # copies `description` into the `oxide:purpose` tag value, so anything
  # outside that set (semicolons, em-dashes, smart quotes…) trips
  # InvalidTagParameterException at create time. Stick to plain ASCII.
  repositories = {
    "oxide-tee" = {
      description = "Nitro EIF wrapper image. PCR0 appears in the tag suffix."
    }
    "oxide-tee-proxy" = {
      description = "HTTP-to-VSOCK proxy bundle image."
    }
  }

  kms_key_arn = aws_kms_key.dev.arn
}

# ---------- Deployer key (value populated out-of-band) ----------

module "bridge_deployer_key" {
  source      = "../../modules/secrets"
  name        = "oxide/dev/bridge-deployer-key"
  description = "Dev L1 deployer EOA private key. 32-byte hex. Funded on Sepolia. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = aws_kms_key.dev.arn

  allowed_reader_arns = [
    local.cd_dev_role_arn,
  ]
}

# Dev L1 (Sepolia) RPC URL. It carries a provider API key, so it lives in Secrets Manager rather
# than the plaintext ssm-params module. A single-node provider (Alchemy) is required, not a
# load-balanced endpoint: drpc's replicas served a just-staged attestation hash as still-unstaged on
# the next pre-flight read, reverting register-enclave's `verifyTeeAttestationSig` (GK-616). Value
# populated out-of-band via `aws secretsmanager put-secret-value`.
module "l1_rpc_url" {
  source      = "../../modules/secrets"
  name        = "oxide/dev/l1-rpc-url"
  description = "Dev L1 (Sepolia) JSON-RPC endpoint URL, including the provider API key. Single-node provider (not load-balanced). Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = aws_kms_key.dev.arn

  allowed_reader_arns = [
    local.cd_dev_role_arn,
  ]
}

# ---------- Non-secret config ----------

module "dev_config" {
  source = "../../modules/ssm-params"
  env    = local.env_name

  parameters = {
    "l1/chain-id" = {
      description = "L1 chain ID. Sepolia for dev."
      value       = "11155111"
    }
    "l2/aztec-node-url" = {
      description = "Aztec testnet RPC endpoint."
      value       = "https://rpc.testnet.aztec-labs.com"
    }
    "l2/rollup-version" = {
      description = "Aztec testnet rollup version pin (hash, not sequential). Refresh from `node_getNodeInfo.result.rollupVersion` when testnet resets."
      value       = "4127419662"
    }
    "l2/sponsored-fpc-address" = {
      description = "SponsoredFPC contract on the Aztec testnet. Lets the dev deployer skip AZT funding for L2 calls."
      value       = "0x254082b62f9108d044b8998f212bb145619d91bfcd049461d74babb840181257"
    }
    "l2/aztec-version" = {
      description = "Aztec toolchain pin. Must match yarn-project/*/package.json + noir-projects/*/Nargo.toml tags."
      value       = "5.0.0-nightly.20260528"
    }
  }
}

# ---------- TEE host ----------

module "nitro_host" {
  source        = "../../modules/nitro-host"
  name          = "tee-dev"
  key_name      = local.ec2_key_name
  instance_type = "c5.xlarge"
}

# ---------- Env-registry bucket + CloudFront (hosts dev.json) ----------

module "env_registry_bucket" {
  source          = "../../modules/env-registry-bucket"
  env             = local.env_name
  bucket_name     = "oxide-env-registry-${local.env_name}"
  kms_key_arn     = aws_kms_key.dev.arn
  writer_role_arn = local.cd_dev_role_arn
}

# ---------- Static sites: registration UI + predicate docs ----------
#
# Aliases + ACM cert are deliberately not set until the root domain
# decision (O2) lands. Both sites currently serve from their auto-generated
# *.cloudfront.net domains.

module "registration_ui" {
  source          = "../../modules/static-site"
  env             = local.env_name
  purpose         = "registration-ui"
  bucket_name     = "oxide-registration-ui-${local.env_name}"
  kms_key_arn     = aws_kms_key.dev.arn
  writer_role_arn = local.cd_dev_role_arn
}

module "predicate_docs" {
  source          = "../../modules/static-site"
  env             = local.env_name
  purpose         = "predicate-docs"
  bucket_name     = "oxide-predicate-docs-${local.env_name}"
  kms_key_arn     = aws_kms_key.dev.arn
  writer_role_arn = local.cd_dev_role_arn
  spa_fallback    = false
}
