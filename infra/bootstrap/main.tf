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

  # Naming.
  host_name         = "tee-${var.deployment_env_name}"     # → oxide-tee-<deployment-env>-host
  svc_host_name     = "svc-${var.deployment_env_name}"     # → oxide-svc-<deployment-env>-host
  relayer_host_name = "relayer-${var.deployment_env_name}" # → oxide-relayer-<deployment-env>-host
  app_kms_alias     = "alias/oxide-${var.deployment_env_name}"
  ssm_path_prefix   = "/oxide/${var.deployment_env_name}"
  secrets_prefix    = "oxide/${var.deployment_env_name}"

  # The one document deploys publish. Its name carries its schema version. `deployments/<env>.json` names the
  # same key as `manifest.key`.
  deployment_env_manifest_schema = "4"
  deployment_env_manifest_key    = "${var.deployment_env_name}.v${local.deployment_env_manifest_schema}.json"

  # ARN of the GitHub OIDC provider this account's deploy/ci roles trust. The provider is
  # account-level provisioning owned outside oxide-infra; every deployment env just reads it.
  oidc_provider_arn = data.aws_iam_openid_connect_provider.github.arn

  # ECR repository names. The deployment env's per-version deploys push the EIF wrapper + proxy here.
  ecr_tee_repo       = "oxide-tee"
  ecr_tee_proxy_repo = "oxide-tee-proxy"

  # ECR repos for the off-chain services. The per-deployment-env service deploy pushes here.
  ecr_account_service_repo  = "oxide-account-service"
  ecr_l1_observer_repo      = "oxide-l1-observer"
  ecr_resolver_service_repo = "oxide-resolver-service"
  ecr_relayer_repo          = "oxide-relayer"

  # ECR repos for the TEE fleet: the identity router (Fargate) and the registrar Lambda image.
  ecr_tee_router_repo    = "oxide-tee-router"
  ecr_tee_registrar_repo = "oxide-tee-registrar"

  # Service ports (must match the systemd units' defaults + the host-stage env).
  account_service_port  = 8082
  resolver_service_port = 8081

  # Resolver substrate naming.
  resolver_vpc_name     = "resolver-${var.deployment_env_name}"
  resolver_db_name      = "resolver-db-${var.deployment_env_name}"
  resolver_cache_name   = "resolver-cache-${var.deployment_env_name}"
  resolver_gateway_name = "resolver-gateway-${var.deployment_env_name}"

  # Typical is the warm p50 at the gateway's 6 vCPU memory setting (~4s, pending dev measurement). Worst is a
  # cold-scale p99 bound (~8s, pending dev measurement): a burst scales out cold environments, and the throttle
  # check bounds all admitted traffic, so it must be sized against cold-scale latency, not warm p99.
  resolve_time_typical_s = 4
  resolve_time_worst_s   = 8

  # Shared L1 chain id, set per env in deployment-envs/<deployment-env>.tfvars (Sepolia by default).
  l1_chain_id = var.l1_chain_id

  # The scoped deploy role's ARN is constructable from account + name, so the
  # buckets and secrets can reference it as a writer/reader without a dependency
  # cycle (the deploy-role module creates the actual role).
  deploy_role_arn = "arn:aws:iam::${var.account_id}:role/oxide-deploy"

  # ---------- GitHub OIDC subjects ----------
  #
  # There is deliberately no Admin OIDC role: the bootstrap is applied by hand
  # (SSO Admin) because it mutates IAM, and a standing GitHub-assumable
  # AdministratorAccess role is the exact blast radius this design removes. CI
  # only ever plans (read-only), via ci-readonly.

  # The oxide repo's per-version deploy workflow references the `<deployment-env>` GitHub
  # Environment, which mints this sub for any triggering ref — what lets a deploy
  # run from a version branch.
  deploy_subjects = [
    "repo:${local.oxide_repo_full}:environment:${var.deployment_env_name}",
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
#  Account guard + default tags
# =============================================================================
#
# Asserts the assumed account at plan time and supplies the default tag set
# every resource inherits. Account-wide settings (EBS default encryption, the
# S3 account public-access block, the GitHub OIDC provider) are account-level
# provisioning owned outside oxide-infra — by the obsidion layer in a shared
# account, or out-of-band in an oxide-dedicated one.

module "account" {
  source              = "../modules/oxide-account"
  account_id          = var.account_id
  deployment_env_name = var.deployment_env_name
}

# The account DNS roots own the public zones and publish the zone ID beside the wildcard
# certificate. Only deployment envs with that prerequisite read it; dev remains ALB-HTTP-only.
data "aws_ssm_parameter" "fleet_route53_zone_id" {
  count = var.fleet_dns_enabled ? 1 : 0
  name  = "${local.ssm_path_prefix}/shared/fleet/route53-zone-id"
}

data "aws_ssm_parameter" "fleet_domain_name" {
  count = var.fleet_dns_enabled ? 1 : 0
  name  = "${local.ssm_path_prefix}/shared/fleet/domain-name"
}

data "aws_ssm_parameter" "fleet_acm_certificate_arn" {
  count = var.fleet_dns_enabled ? 1 : 0
  name  = "${local.ssm_path_prefix}/shared/fleet/acm-certificate-arn"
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

# One oxide env per account, so the deployment env owns its account's state backend
# (KMS key, S3 bucket, DynamoDB lock table) outright. The root-only policy is
# simple enough to attach inline via the module's policy_json.
module "tfstate_kms" {
  source      = "../modules/kms-key"
  description = "Encrypts oxide-infra Terraform state."
  alias       = var.state_kms_alias
  policy_json = data.aws_iam_policy_document.tfstate_kms.json
}

moved {
  from = aws_kms_key.tfstate
  to   = module.tfstate_kms.aws_kms_key.this
}
moved {
  from = aws_kms_alias.tfstate
  to   = module.tfstate_kms.aws_kms_alias.this
}

# ---------- S3 state bucket ----------

# Dedicated bucket for this deployment env's Terraform state. secure-bucket supplies
# versioning, SSE with the tfstate CMK, the full public-access block,
# BucketOwnerEnforced, and prevent_destroy. No access logging by design: a log
# bucket would itself need a log bucket (turtles all the way down), and
# CloudTrail data events cover S3 access for forensics.
module "tfstate_bucket" {
  source      = "../modules/secure-bucket"
  name        = local.state_bucket_name
  kms_key_arn = module.tfstate_kms.arn
}

# Map the previously-inlined state-bucket resource addresses onto the
# secure-bucket module so the live bucket is renamed in state, never recreated.
moved {
  from = aws_s3_bucket.tfstate
  to   = module.tfstate_bucket.aws_s3_bucket.this
}
moved {
  from = aws_s3_bucket_versioning.tfstate
  to   = module.tfstate_bucket.aws_s3_bucket_versioning.this
}
moved {
  from = aws_s3_bucket_server_side_encryption_configuration.tfstate
  to   = module.tfstate_bucket.aws_s3_bucket_server_side_encryption_configuration.this
}
moved {
  from = aws_s3_bucket_public_access_block.tfstate
  to   = module.tfstate_bucket.aws_s3_bucket_public_access_block.this
}
moved {
  from = aws_s3_bucket_ownership_controls.tfstate
  to   = module.tfstate_bucket.aws_s3_bucket_ownership_controls.this
}

# ---------- DynamoDB lock table ----------

resource "aws_dynamodb_table" "tfstate_locks" {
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
#   - the deployment-env manifest S3 bucket
#   - ECR repos (CMK upgrade from the default alias/aws/ecr)
#   - Secrets Manager secrets
#   - the TEE host root EBS volume

# No policy_json: the policy grants CloudFront Decrypt scoped to distribution
# ARNs that depend on this key, so it's attached via aws_kms_key_policy.app below
# (a standalone resource) to avoid a create-time cycle.
module "app_kms" {
  source      = "../modules/kms-key"
  description = "Customer-managed KMS key for oxide ${var.deployment_env_name} workloads (S3, ECR, Secrets Manager, EBS)."
  alias       = local.app_kms_alias
}

moved {
  from = aws_kms_key.app
  to   = module.app_kms.aws_kms_key.this
}
moved {
  from = aws_kms_alias.app
  to   = module.app_kms.aws_kms_alias.this
}

# CloudFront serves the deployment-env manifest objects and, where public EIFs
# are on, the measured EIFs. Both are SSE-KMS encrypted under this key. Its OAC reaches S3 as the cloudfront.amazonaws.com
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
      values = concat(
        [module.deployment_env_manifest_bucket.cloudfront_distribution_arn],
        module.tee_fleet.public_eifs_distribution_arns,
      )
    }
  }
}

resource "aws_kms_key_policy" "app" {
  key_id = module.app_kms.key_id
  policy = data.aws_iam_policy_document.app_kms.json
}

# =============================================================================
#  GitHub OIDC provider + plan-only CI role
# =============================================================================
#
# The PR plan-only read role. There is no Admin OIDC role: the bootstrap is
# applied by hand (SSO Admin) — see README. The account's GitHub OIDC provider
# is account-level provisioning owned outside oxide-infra (it must exist before
# the first apply — see README prerequisites); this root only reads it, and the
# scoped deploy role (deploy_role below) and this ci-readonly role both trust it.

module "github_oidc" {
  source       = "../modules/github-oidc"
  account_id   = var.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo
  provider_arn = local.oidc_provider_arn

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

# The account's pre-existing GitHub OIDC provider (account-level provisioning,
# owned outside oxide-infra — by the obsidion layer in a shared account, or
# created out-of-band in an oxide-dedicated one). The lookup fails loudly if it
# is absent.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

# =============================================================================
#  CI state access
# =============================================================================
#
# AWS's managed ReadOnlyAccess intentionally omits kms:Decrypt (a data-plane
# action), so `terraform plan` against the SSE-KMS state bucket fails for the
# ci-readonly role without this. KMS evaluates permissions against the key ARN,
# so scope to the state key created in this same root.

data "aws_iam_policy_document" "tfstate_decrypt" {
  statement {
    sid       = "DecryptTfstate"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [module.tfstate_kms.arn]
  }
}

resource "aws_iam_role_policy" "ci_readonly_tfstate_decrypt" {
  name   = "tfstate-decrypt"
  role   = "oxide-ci-readonly"
  policy = data.aws_iam_policy_document.tfstate_decrypt.json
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
    (local.ecr_account_service_repo) = {
      description = "account-service image: bundler + paymaster + domain signer."
    }
    (local.ecr_l1_observer_repo) = {
      description = "L1 observer Lambda image: portal escrow metrics."
    }
    (local.ecr_resolver_service_repo) = {
      description = "resolver-service image: ENS CCIP gateway + SIPA watcher."
    }
    (local.ecr_relayer_repo) = {
      description = "relayer image: L1 operation executor including deposit sweeps + tipped withdrawal processor."
    }
    (local.ecr_tee_router_repo) = {
      description = "TEE fleet identity router image. Runs as a Fargate service per version."
    }
    (local.ecr_tee_registrar_repo) = {
      description = "TEE fleet registrar Lambda image. One function per version."
    }
  }

  kms_key_arn = module.app_kms.arn
}

# =============================================================================
#  Deployment-env manifest bucket
# =============================================================================
#
# Deployment-env manifest bucket + CloudFront. Hosts `<deployment-env>.v4.json` — the
# deployment list every consumer pins into. The scoped deploy role (constructed ARN) is the
# writer, and its bucket-policy grant carries the SSE-KMS condition. Uses the
# shared static-site module in its path-served mode: a single well-known file
# fetched by explicit path, no SPA fallback, no default root object, and a
# bucket policy that withholds DeleteObject from the writer.
module "deployment_env_manifest_bucket" {
  source              = "../modules/static-site"
  deployment_env_name = var.deployment_env_name
  purpose             = "deployment-env-manifest"
  bucket_name         = "oxide-deployment-env-manifest-${var.deployment_env_name}"
  kms_key_arn         = module.app_kms.arn
  writer_role_arn     = local.deploy_role_arn

  spa_fallback        = false
  default_root_object = ""
  allow_writer_delete = false
  cors                = true
}

moved {
  from = module.env_registry_bucket
  to   = module.deployment_env_manifest_bucket
}

# This bucket used to be named `oxide-env-registry-<deployment-env>`, which kept it on the OPA
# s3.rego whitelist of buckets allowed to be public. That escape hatch was never used: secure-bucket
# pins all four public-access toggles to true, and CloudFront-with-OAC is the only reader. The name
# no longer needs to match a whitelist, so the prefix assertion that guarded it is gone.
#
# Renaming the bucket REPLACES it (S3 bucket names are immutable), and secure-bucket's
# prevent_destroy makes that plan fail outright. The migration (verified on dev) instead removes the
# old bucket from state — the apply then creates the new bucket and leaves the old one intact in AWS:
#   1. Back up every object in the bucket (the bucket is versioned, but the copy is the cheap safety net):
#        aws s3 sync s3://oxide-env-registry-<deployment-env>/ /tmp/<deployment-env>-manifest/
#   2. terraform state rm \
#        module.env_registry_bucket.module.bucket.aws_s3_bucket.this \
#        module.env_registry_bucket.module.bucket.aws_s3_bucket_ownership_controls.this \
#        module.env_registry_bucket.module.bucket.aws_s3_bucket_public_access_block.this \
#        module.env_registry_bucket.module.bucket.aws_s3_bucket_server_side_encryption_configuration.this \
#        module.env_registry_bucket.module.bucket.aws_s3_bucket_versioning.this \
#        module.env_registry_bucket.aws_s3_bucket_policy.this \
#        'module.env_registry_bucket.aws_s3_bucket_cors_configuration.this[0]'
#      (keep the CloudFront distribution + OAC — they update in place to the new origin)
#   3. terraform apply, then copy every object into the new bucket:
#        aws s3 sync /tmp/<deployment-env>-manifest/ \
#          s3://oxide-deployment-env-manifest-<deployment-env>/ \
#          --content-type application/json --sse aws:kms --sse-kms-key-id alias/oxide-<deployment-env>
#   4. Delete the orphaned oxide-env-registry-<deployment-env> bucket by hand once the new URL serves.

# =============================================================================
#  Secrets
# =============================================================================
#
# Secret slots. Values are seeded out-of-band (`aws secretsmanager
# put-secret-value`) so key material never lands in state or plan output. The
# scoped deploy role (constructed ARN) is the only allowed reader.

# The per-version deploy (state.ts deployerKey) and the shared L1 deploy read this same slot. An env
# applied while the slot was named bridge-deployer-key must have its value copied to the new name
# before this rename applies — the rename replaces the secret, it cannot carry the value over.
module "portal_deployer_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/portal-deployer-key"
  description = "L1 deployer EOA private key. 32-byte hex. Funded on the env's L1. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

moved {
  from = module.bridge_deployer_key
  to   = module.portal_deployer_key
}

# L1 RPC URL carries a provider API key, so it lives in Secrets Manager rather
# than plaintext SSM. A single-node provider (e.g. Alchemy) is required, not a
# load-balanced endpoint: load-balanced replicas serve a just-staged attestation
# hash as still-unstaged on the next pre-flight read, reverting the on-chain
# attestation verify during enclave registration. The relayer, the resolver, the
# account service, the deploy, and enclave registration read this secret.
module "l1_rpc_url" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/l1-rpc-url"
  description = "L1 JSON-RPC endpoint URL incl. provider API key. Single-node provider (not load-balanced). Critical readers only. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

# The L1 observer and other non-critical readers. A load-balanced endpoint is
# acceptable: these readers do not stage attestations. Prod uses a provider app
# other than l1-rpc-url, so metrics traffic stays off that app's rate limit.
# Dev and staging may store the same URL.
module "l1_metrics_rpc_url" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/l1-metrics-rpc-url"
  description = "L1 JSON-RPC endpoint URL for the L1 observer and other non-critical readers. Use a provider app other than l1-rpc-url in prod. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn, module.l1_observer.execution_role_arn]
}

# Etherscan V2 API key (one key authorizes every chain). Both L1 deploys verify
# their contracts' source on the block explorer at broadcast time: the shared L1
# deploy verifies the token + cert manager + validator; the per-version deploy
# verifies the portal + escape-door verifiers. Stored per-deployment-env
# so the deploy role's read stays scoped to oxide/<deployment-env>/*.
module "etherscan_api_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/etherscan-api-key"
  description = "Etherscan V2 API key. One key across all chains. Authorizes block-explorer source verification of deployed L1 contracts. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

# ---------- Off-chain service signer keys + accounts ----------
#
# The per-deployment-env service deploy reads these and writes them into /etc/default/<svc>.
# account-service: domain-owner-key (signs NameClaim authorizations), optional
# Pimlico credentials (switch paymaster + bundler to Pimlico), and the self-mode
# paymaster-signer-key / bundler-key fallback.
# resolver-service: resolver-record-owner-key (L1 EOA owning the resolver record),
# resolver-circuit-key (the circuit resolverPrivateKey whose pubkey is registered).
# The resolver's L2 publishing account is not seeded here — the resolver cutover generates it
# into version-scoped SSM, like the operator account.
# relayer: optional prover-node-url (ProverNode RPC endpoint used to request early withdrawal
# proofs). The relayer's L1 signing key is version-scoped and lives in SSM
# (/oxide/<deployment-env>/versions/<version>/relayer-key), seeded by the per-version seed.

module "domain_owner_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/domain-owner-key"
  description = "account-service domain owner EOA private key. 32-byte hex. Signs registry NameClaim authorizations. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

# Empty slot = every oxide service calls the anonymous endpoint, where the rate limit counts each
# source address once and the whole fleet leaves through one NAT address.
module "aztec_node_api_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/aztec-node-api-key"
  description = "Optional Aztec node API key. Sent as the `x-api-key` header by the relayer, the resolver watcher, the L1 observer and the deploy tooling. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn, module.l1_observer.execution_role_arn]
}

module "pimlico_api_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/pimlico-api-key"
  description = "Optional Pimlico API key. When populated, account-service uses Pimlico for both verifying-paymaster sponsorship and bundling. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

module "pimlico_sponsorship_policy_id" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/pimlico-sponsorship-policy-id"
  description = "Optional Pimlico sponsorship policy id. Used only when pimlico-api-key is populated. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

module "paymaster_signer_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/paymaster-signer-key"
  description = "account-service paymaster signer EOA private key. 32-byte hex. Signs verifying-paymaster sponsorships. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

module "bundler_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/bundler-key"
  description = "account-service bundler EOA private key. 32-byte hex. Broadcasts bootstrap + bundle txs and receives the gas refund. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

module "resolver_record_owner_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/resolver-record-owner-key"
  description = "resolver-service record owner EOA private key. 32-byte hex. Owns the on-chain resolver record. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

module "resolver_circuit_key" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/resolver-circuit-key"
  description = "resolver-service circuit resolverPrivateKey. 32-byte secp256k1 hex. Its public key must be the one registered on-chain. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

module "prover_node_url" {
  source      = "../modules/secrets"
  name        = "${local.secrets_prefix}/prover-node-url"
  description = "oxide-relayer ProverNode JSON-RPC endpoint URL for early withdrawal proofs. Populated out-of-band."
  kms_key_arn = module.app_kms.arn

  allowed_reader_arns = [local.deploy_role_arn]
}

# =============================================================================
#  TEE host substrate
# =============================================================================
#
# The host role + instance profile every fleet host runs under. module.tee_fleet attaches the fleet's
# grants to this role; the fleet's per-version launch template carries the profile.

module "tee_host" {
  source = "../modules/tee-host-role"
  name   = local.host_name
}

# =============================================================================
#  Off-chain service substrate (EIP + host)
# =============================================================================
#
# Off-chain HTTP services run per env on one shared host, reached at the host's
# stable EIP:
#   - account-service: directly on its port. Testnet-only posture — it verifies
#     nothing and its signatures cost nothing on Sepolia.
#   - the resolver's deposit watcher/broadcaster: no public listener at all, just a
#     loopback /health for the host staging's gate. The ENS CCIP gateway half is
#     PUBLIC and served by the elastic Lambda fleet, not by this host.
# The desired deploy's `infra/environment` root launches the host and associates the EIP, and the
# deploy stages services over SSM. The relayer does NOT live here:
# each version runs its own relayer host (see the relayer-host substrate below).
#
# Network: the default VPC, mirroring the tee-host substrate. Pass a dedicated VPC
# by threading vpc_id through the service-host module.

data "aws_vpc" "default" {
  default = true
}

# Stable Elastic IP for the service host. account-service is reached directly on
# its port; the resolver watcher and the relayer have no inbound listener.
# Allocation only; the per-deployment-env service deploy associates it to the
# launched instance at RunInstances time.
resource "aws_eip" "svc_host" {
  domain = "vpc"
  tags = {
    Name = "oxide-svc-${var.deployment_env_name}-host"
  }
}

# Service host substrate: launch template + SG + host role/instance profile. No
# running instance — the per-deployment-env service deploy launches one host from this
# template and associates the EIP. The host SG opens the account port publicly
# (testnet posture).
module "service_host" {
  source   = "../modules/service-host"
  name     = local.svc_host_name
  key_name = var.ec2_key_name

  deployment_env_name = var.deployment_env_name

  instance_type = var.svc_host_instance_type

  vpc_id = data.aws_vpc.default.id

  account_service_port  = local.account_service_port
  resolver_service_port = local.resolver_service_port

  root_volume_kms_key_id = module.app_kms.arn
}

# =============================================================================
#  Relayer host substrate (per-version)
# =============================================================================
#
# Relayer host substrate: launch template + SG (egress-only) + host role/instance
# profile. No running instance — each version's `infra/version` root launches one
# small host (`oxide-relayer-<deployment-env>-<version>-host`), so relayers for
# two versions run side by side during a migration. Destroying the version's root
# terminates it. The relayer signs with a version-scoped L1 key seeded into the
# version's SSM scope; its address is published in the deployment env manifest entry so it
# can be looked up and funded.

module "relayer_host" {
  source   = "../modules/relayer-host"
  name     = local.relayer_host_name
  key_name = var.ec2_key_name

  deployment_env_name = var.deployment_env_name
  region              = var.region

  vpc_id = data.aws_vpc.default.id

  # This topic takes every resolver and relayer alarm, not just resolver ones, and keeps the name it was
  # created with. It is the only topic in this file whose policy grants cloudwatch.amazonaws.com publish
  # rights; the fleet alarms use their own topic.
  alarm_sns_topic_arn = aws_sns_topic.resolver_budget.arn

  telemetry_missing_minutes = var.alert_thresholds.labs_relayer_missing_minutes

  root_volume_kms_key_id = module.app_kms.arn
}

# =============================================================================
#  TEE fleet substrate
# =============================================================================
#
# Shared substrate for the per-version TEE fleets: EIF artifacts bucket, ECS
# cluster (router services), Cloud Map namespace, fleet IAM (router task/exec
# roles, registrar Lambda role, host-role additions), ALB/router SGs, and the
# registrar key secret slot. Per-version resources (ASG, ALB, router service,
# registrar Lambda) are created by the deploy's `infra/version` root and destroyed
# with it.

module "tee_fleet" {
  source                = "../modules/tee-fleet"
  deployment_env_name   = var.deployment_env_name
  account_id            = var.account_id
  region                = var.region
  kms_key_arn           = module.app_kms.arn
  vpc_id                = data.aws_vpc.default.id
  host_role_name        = module.tee_host.host_role_name
  deploy_role_arn       = local.deploy_role_arn
  container_insights    = var.tee_fleet_container_insights
  geo_blocked_countries = var.geo_blocked_countries
  public_eifs_enabled   = var.public_eifs_enabled
  # The public CDN host. The wildcard fleet certificate covers cdn.<fleet domain>.
  public_eifs_dns = var.fleet_dns_enabled ? {
    domain_name         = "cdn.${nonsensitive(data.aws_ssm_parameter.fleet_domain_name[0].value)}"
    zone_id             = nonsensitive(data.aws_ssm_parameter.fleet_route53_zone_id[0].value)
    acm_certificate_arn = nonsensitive(data.aws_ssm_parameter.fleet_acm_certificate_arn[0].value)
  } : null
}

# =============================================================================
#  Resolver gateway substrate (elastic CCIP proving)
# =============================================================================
#
# The ENS CCIP gateway scales elastically: a stateless gateway fleet behind an HTTP API, sharing one SQL store (nonce
# counters, resolution records, the watcher's scan cursor) and one cache holding the fleet-wide rate-limit buckets. The
# singleton deposit watcher/broadcaster stays on the svc host and joins the same store across a VPC peering.
#
# One CCIP resolve is seconds of proving that saturates several vCPUs, so the cost asymmetry against an attacker is
# brutal and gateway availability under sustained attack is an explicit non-goal. Spend is bounded instead, by two
# knobs: the function's reserved concurrency and the API stage's throttle.
#
# The gateway's Lambda function is created imperatively by the deploy (see modules/resolver-gateway); this root
# provisions only substrate.

module "resolver_vpc" {
  source     = "../modules/vpc"
  name       = local.resolver_vpc_name
  cidr_block = var.vpc_cidr
}

# The svc host carrying the watcher lives in the default VPC, so the two are peered and each side routed to the other.
resource "aws_vpc_peering_connection" "resolver" {
  vpc_id      = module.resolver_vpc.vpc_id
  peer_vpc_id = data.aws_vpc.default.id
  auto_accept = true

  requester {
    allow_remote_vpc_dns_resolution = true
  }
  accepter {
    allow_remote_vpc_dns_resolution = true
  }

  tags = {
    Name = "oxide-${local.resolver_vpc_name}-to-default"
  }
}

resource "aws_route" "resolver_to_default" {
  route_table_id            = module.resolver_vpc.private_route_table_id
  destination_cidr_block    = data.aws_vpc.default.cidr_block
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

resource "aws_route" "default_to_resolver" {
  route_table_id            = data.aws_vpc.default.main_route_table_id
  destination_cidr_block    = module.resolver_vpc.cidr_block
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

# The gateway Lambda sends OTLP exports to the OTel collector through the resolver VPC peering. The collector ENIs
# are in the tee-fleet private subnets. Those subnets use their own route table, not the default VPC's main table.
# This route sends the collector's reply traffic back through the peering connection. Without this route, the reply
# traffic goes to the NAT gateway and never arrives.
resource "aws_route" "fleet_private_to_resolver" {
  route_table_id            = module.tee_fleet.private_route_table_id
  destination_cidr_block    = module.resolver_vpc.cidr_block
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

# Connection URLs the gateway and watcher read. Created here (not via modules/secrets, which owns metadata only) because
# the apply already holds both values — composing them by hand would be a seeding step that could silently drift from
# the endpoints Terraform manages. The secret and its value are separate resources so the gateway can depend on the ARN
# while the store depends on the gateway's security group.
#
# Reads are governed by identity policies: the deploy role's grant over `oxide/<deployment-env>/*`, and the gateway execution
# role's explicit grant on exactly these ARNs.
resource "aws_secretsmanager_secret" "resolver_db_url" {
  # checkov:skip=CKV2_AWS_57:No rotation — the credential behind this URL is deliberately static (see modules/resolver-db/README.md).
  name        = "${local.secrets_prefix}/resolver-db-url"
  description = "postgres:// URL for the resolver store, via its RDS Proxy. Written by the infra apply from values Terraform holds."
  kms_key_id  = module.app_kms.arn

  recovery_window_in_days = 7
}

# Write-only secret values: plan/refresh checks version existence via ListSecretVersionIds instead of
# reading the value back with GetSecretValue, which the plan-only ci-readonly role is denied. The
# wo_version fingerprint rewrites the version whenever the composed value changes.
locals {
  resolver_db_url = format(
    "postgres://%s:%s@%s:5432/%s",
    module.resolver_db.master_username,
    urlencode(module.resolver_db.master_password),
    module.resolver_db.proxy_endpoint,
    module.resolver_db.database_name,
  )
}

resource "aws_secretsmanager_secret_version" "resolver_db_url" {
  secret_id                = aws_secretsmanager_secret.resolver_db_url.id
  secret_string_wo         = local.resolver_db_url
  secret_string_wo_version = parseint(substr(sha256(local.resolver_db_url), 0, 8), 16)
}

resource "aws_secretsmanager_secret" "resolver_redis_url" {
  # checkov:skip=CKV2_AWS_57:Rotating the AUTH token behind this URL is a coordinated cache + secret change, not something a rotation lambda can do unattended.
  name        = "${local.secrets_prefix}/resolver-redis-url"
  description = "rediss:// URL for the resolver rate-limiter cache. Written by the infra apply from values Terraform holds."
  kms_key_id  = module.app_kms.arn

  recovery_window_in_days = 7
}

locals {
  resolver_redis_url = format(
    "rediss://:%s@%s:%d",
    urlencode(module.resolver_cache.auth_token),
    module.resolver_cache.endpoint,
    module.resolver_cache.port,
  )
}

resource "aws_secretsmanager_secret_version" "resolver_redis_url" {
  secret_id                = aws_secretsmanager_secret.resolver_redis_url.id
  secret_string_wo         = local.resolver_redis_url
  secret_string_wo_version = parseint(substr(sha256(local.resolver_redis_url), 0, 8), 16)
}

# Budget alert (no automated breaker — the concurrency and throttle knobs are the enforcement; this is the notification
# that a knob is set wrong).
resource "aws_sns_topic" "resolver_budget" {
  # checkov:skip=CKV_AWS_26:Topic carries budget and alarm notifications — no secret material — so the default AWS-managed key is sufficient.
  name = "oxide-resolver-budget-${var.deployment_env_name}"
}

resource "aws_sns_topic_subscription" "resolver_budget_email" {
  count     = var.budget_alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.resolver_budget.arn
  protocol  = "email"
  endpoint  = var.budget_alert_email
}

# Both publishers reach SNS as service principals, which the default topic policy (account principals only) does not
# cover — without this the budget and the alarm both fail to notify, silently.
data "aws_iam_policy_document" "resolver_budget_topic" {
  # checkov:skip=CKV_AWS_356:Topic policies attach to the topic itself, so resources = [its arn] is already the tightest scope; the service grants are further scoped by SourceAccount/SourceArn.
  statement {
    sid       = "AllowBudgetsAndAlarmsPublish"
    effect    = "Allow"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.resolver_budget.arn]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com", "cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "resolver_budget" {
  arn    = aws_sns_topic.resolver_budget.arn
  policy = data.aws_iam_policy_document.resolver_budget_topic.json
}

# The budget has its own topic so the Slack channel can subscribe to it. The alarm topic above stays unsubscribed from
# Slack, because EventBridge already posts each alarm with its own message (alerting.tf).
resource "aws_sns_topic" "budget" {
  # checkov:skip=CKV_AWS_26:The topic is unencrypted on purpose. It carries only budget amounts and thresholds, and AWS Budgets cannot publish to a topic encrypted with the AWS-managed SNS key.
  name = "oxide-budget-${var.deployment_env_name}"
}

resource "aws_sns_topic_subscription" "budget_email" {
  count     = var.budget_alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.budget.arn
  protocol  = "email"
  endpoint  = var.budget_alert_email
}

data "aws_iam_policy_document" "budget_topic" {
  # checkov:skip=CKV_AWS_356:Topic policies attach to the topic itself, so resources = [its arn] is already the tightest scope; the service grant is further scoped by SourceAccount.
  statement {
    sid       = "AllowBudgetsPublish"
    effect    = "Allow"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.budget.arn]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "budget" {
  arn    = aws_sns_topic.budget.arn
  policy = data.aws_iam_policy_document.budget_topic.json
}

resource "aws_budgets_budget" "resolver" {
  name         = "oxide-${var.deployment_env_name}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_limit_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Actual spend at 100%, and forecast at 80% so a runaway trend surfaces days before the month closes.
  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.budget.arn]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 80
    threshold_type            = "PERCENTAGE"
    notification_type         = "FORECASTED"
    subscriber_sns_topic_arns = [aws_sns_topic.budget.arn]
  }

  # CreateBudget validates that it may publish to the topic, so the policy granting that has to land first.
  depends_on = [aws_sns_topic_policy.budget]
}

module "resolver_gateway" {
  source     = "../modules/resolver-gateway"
  name       = local.resolver_gateway_name
  account_id = var.account_id
  region     = var.region

  deployment_env_name = var.deployment_env_name

  vpc_id      = module.resolver_vpc.vpc_id
  kms_key_arn = module.app_kms.arn

  # The circuit key slot the EC2 service already reads — one source of truth for the key whose public half is
  # registered on-chain.
  runtime_secret_arns = [
    module.l1_rpc_url.arn,
    module.resolver_circuit_key.arn,
    aws_secretsmanager_secret.resolver_db_url.arn,
    aws_secretsmanager_secret.resolver_redis_url.arn,
  ]

  alarm_sns_topic_arn = aws_sns_topic.resolver_budget.arn
  throttle_rate       = var.resolver_api_throttle_rate
  throttle_burst      = var.resolver_api_throttle_burst

  failed_request_threshold                 = var.alert_thresholds.resolver_failure_count
  failed_request_window_minutes            = var.alert_thresholds.resolver_failure_window_minutes
  watcher_stall_threshold_seconds          = var.alert_thresholds.watcher_stall_minutes * 60
  watcher_telemetry_missing_minutes        = var.alert_thresholds.watcher_missing_minutes
  watcher_broadcast_failure_threshold      = var.alert_thresholds.watcher_broadcast_failure_count
  watcher_broadcast_failure_window_minutes = var.alert_thresholds.watcher_broadcast_failure_window_minutes

  geo_blocked_countries = var.geo_blocked_countries
}

module "resolver_db" {
  source = "../modules/resolver-db"
  name   = local.resolver_db_name
  region = var.region

  vpc_id             = module.resolver_vpc.vpc_id
  private_subnet_ids = module.resolver_vpc.private_subnet_ids

  gateway_security_group_id = module.resolver_gateway.security_group_id
  peer_cidr_block           = data.aws_vpc.default.cidr_block

  kms_key_arn            = module.app_kms.arn
  credential_secret_name = "${local.secrets_prefix}/resolver-db-master"
}

module "resolver_cache" {
  source = "../modules/resolver-cache"
  name   = local.resolver_cache_name

  vpc_id             = module.resolver_vpc.vpc_id
  private_subnet_ids = module.resolver_vpc.private_subnet_ids

  gateway_security_group_id = module.resolver_gateway.security_group_id
}

# Admitted load must not exceed what the concurrency cap can actually serve (Little's law): if it does, the overflow
# gets Lambda-throttle 5xx from inside the system instead of a clean 429 at the edge, and the operator loses the signal
# that the knobs are mis-set.
check "resolver_throttle_fits_concurrency" {
  assert {
    condition = (var.resolver_api_throttle_rate * local.resolve_time_worst_s
    + var.resolver_api_throttle_burst) <= var.resolver_gateway_reserved_concurrency
    error_message = "resolver_api_throttle_rate (${var.resolver_api_throttle_rate}/s) × ${local.resolve_time_worst_s}s worst-case resolve (typical ${local.resolve_time_typical_s}s) + burst (${var.resolver_api_throttle_burst}) exceeds reserved concurrency (${var.resolver_gateway_reserved_concurrency}). Raise the concurrency or lower the throttle."
  }
}

# =============================================================================
#  OTel collector (metrics pipeline)
# =============================================================================
#
# The env's private OpenTelemetry collector: services export OTLP/HTTP metrics to the endpoint in
# /oxide/<env>/shared/otel/collector-endpoint, and the collector forwards them to CloudWatch under the
# Oxide namespace and, when global_otel_endpoint is set, to the global Aztec collector behind Grafana.
# It holds the account's only metric-write identity; producers are allow-listed by security group
# (default VPC) or CIDR (peered resolver VPC). See modules/otel-collector.

module "l1_observer" {
  source              = "../modules/l1-observer"
  account_id          = var.account_id
  deployment_env_name = var.deployment_env_name
  kms_key_arn         = module.app_kms.arn
  region              = var.region
  vpc_id              = data.aws_vpc.default.id
  l1_rpc_secret_arn   = module.l1_metrics_rpc_url.arn

  alarm_sns_topic_arn           = aws_sns_topic.resolver_budget.arn
  deposit_subsidy_low_tokens    = var.alert_thresholds.l1_observer_deposit_subsidy_low_tokens
  withdrawal_subsidy_low_tokens = var.alert_thresholds.l1_observer_withdrawal_subsidy_low_tokens
  fpc_funder_bounty_tokens      = var.alert_thresholds.l1_observer_fpc_funder_bounty_tokens
  fpc_funder_bounty_minutes     = var.alert_thresholds.l1_observer_fpc_funder_bounty_minutes
  token_symbol                  = var.l1_observer_token_symbol
  escrow_drop_alarm_tokens      = var.alert_thresholds.l1_observer_escrow_drop_tokens
  missing_alarm_minutes         = var.alert_thresholds.l1_observer_missing_minutes
  lambda_error_alarm_count      = var.alert_thresholds.l1_observer_error_count
  aztec_node_api_key_secret_arn = module.aztec_node_api_key.arn
  check_failure_minutes         = var.alert_thresholds.l1_observer_check_failure_minutes
  check_failure_count           = var.alert_thresholds.l1_observer_check_failure_count
}

module "otel_collector" {
  source     = "../modules/otel-collector"
  env_name   = var.deployment_env_name
  account_id = var.account_id
  region     = var.region

  vpc_id = data.aws_vpc.default.id
  # The fleet's private tier: no public address, egress via its NAT.
  subnet_ids = module.tee_fleet.private_subnet_ids

  producer_security_group_ids = {
    tee-router    = module.tee_fleet.router_security_group_id
    tee-registrar = module.tee_fleet.registrar_security_group_id
    l1-observer   = module.l1_observer.security_group_id
    svc-host      = module.service_host.security_group_id
    relayer-host  = module.relayer_host.security_group_id
  }

  peer_vpcs = {
    resolver = {
      vpc_id     = module.resolver_vpc.vpc_id
      cidr_block = module.resolver_vpc.cidr_block
    }
  }

  alarm_sns_topic_arn       = module.tee_fleet.alarms_topic_arn
  heartbeat_missing_minutes = var.alert_thresholds.collector_missing_minutes

  # Null keeps the env CloudWatch-only. Set only after /oxide/<env>/secrets/global-otel-api-key exists.
  global_otel_endpoint = var.global_otel_endpoint
}

# =============================================================================
#  Scoped deploy role
# =============================================================================
#
# The scoped per-version deploy role + its permissions boundary. Assumed by
# the oxide repo's per-version deploy workflow via GitHub OIDC. No IAM-write, no
# terraform-admin — see modules/deploy-role.
#
# Its role name (oxide-deploy) is also referenced as a constructed ARN by the buckets (writer) and
# secrets (reader); that string is local.deploy_role_arn, which must stay in sync with this module's
# `name`.

module "deploy_role" {
  source            = "../modules/deploy-role"
  name              = "deploy"
  description       = "Scoped per-version deploy role for ${var.deployment_env_name}. No IAM-write, no terraform-admin."
  account_id        = var.account_id
  region            = var.region
  oidc_provider_arn = local.oidc_provider_arn
  subject_patterns  = local.deploy_subjects

  # The nightly migration's single OIDC session must outlive its ~2h run; the 1h default expires mid-run.
  max_session_seconds = 21600

  ssm_path_prefix     = local.ssm_path_prefix
  secrets_name_prefix = local.secrets_prefix

  ecr_repository_arns = values(module.ecr.repository_arns)

  # Off-chain service substrate: launch the svc host, PassRole its host role, and associate the
  # host EIP. account-service is reached at the EIP directly; the resolver watcher takes no inbound.
  service_host_role_arn       = module.service_host.host_role_arn
  service_launch_template_arn = module.service_host.launch_template_arn

  # Per-version relayer hosts: launch from the relayer template, PassRole its host role.
  relayer_host_role_arn       = module.relayer_host.host_role_arn
  relayer_launch_template_arn = module.relayer_host.launch_template_arn

  # The resolver gateway function is deploy-owned (Terraform provisions only its substrate), so the deploy role can
  # create/update it and PassRole its bootstrap-minted execution role.
  resolver_gateway_execution_role_arn    = module.resolver_gateway.execution_role_arn
  generation_gateway_execution_role_arns = [for gateway in module.generation_gateway : gateway.execution_role_arn]

  manifest_bucket_arn = module.deployment_env_manifest_bucket.bucket_arn
  cloudfront_distribution_arns = [
    module.deployment_env_manifest_bucket.cloudfront_distribution_arn,
  ]

  host_role_arn = module.tee_host.host_role_arn
  kms_key_arn   = module.app_kms.arn

  # TEE fleet: per-version ASG/ALB/router/registrar creation + EIF artifact pushes. The literal
  # bool gates the fleet inline policy's count — a resource attribute there would be unknowable at
  # plan time.
  fleet_enabled             = true
  fleet_bucket_arn          = module.tee_fleet.eif_bucket_arn
  tfstate_bucket_arn        = module.tfstate_bucket.arn
  tfstate_key_prefix        = "oxide-infra/${var.deployment_env_name}/versions"
  tfstate_kms_key_arn       = module.tfstate_kms.arn
  fleet_route53_zone_arn    = var.fleet_dns_enabled ? "arn:aws:route53:::hostedzone/${nonsensitive(data.aws_ssm_parameter.fleet_route53_zone_id[0].value)}" : ""
  router_task_role_arn      = module.tee_fleet.router_task_role_arn
  router_execution_role_arn = module.tee_fleet.router_execution_role_arn
  registrar_role_arn        = module.tee_fleet.registrar_role_arn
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
#   - The shared L1 deploy writes /oxide/<deployment-env>/l1/{test-token-address,
#     cert-manager,nitro-validator,price-feed,aztec-registry}.
#   - The desired deploy records /oxide/<deployment-env>/versions/<version>/desired-runtime through
#     infra/version, and `deploy/deploy seed-label` writes each label's secrets beside it.
# Terraform managing those would fight the deploy role's put-parameter writes.

module "shared_config" {
  source              = "../modules/ssm-params"
  deployment_env_name = var.deployment_env_name

  parameters = {
    "l1/chain-id" = {
      description = "L1 chain ID for this env (e.g. 11155111 = Sepolia, 31337 = local anvil). Shared across versions."
      value       = local.l1_chain_id
    }

    "shared/kms-key-arn" = {
      description = "App CMK ARN. Used for SSE-KMS S3 writes, Secrets reads, ECR/EBS encryption."
      value       = module.app_kms.arn
    }
    "shared/kms-alias" = {
      description = "App CMK alias."
      value       = module.app_kms.alias_name
    }

    "shared/ecr/oxide-tee-uri" = {
      description = "ECR repo URI for the oxide-tee EIF wrapper image."
      value       = module.ecr.repository_urls[local.ecr_tee_repo]
    }
    "shared/ecr/oxide-tee-proxy-uri" = {
      description = "ECR repo URI for the oxide-tee-proxy bundle image."
      value       = module.ecr.repository_urls[local.ecr_tee_proxy_repo]
    }

    "shared/ecr/oxide-account-service-uri" = {
      description = "ECR repo URI for the account-service image."
      value       = module.ecr.repository_urls[local.ecr_account_service_repo]
    }
    "shared/ecr/oxide-l1-observer-uri" = {
      description = "ECR repo URI for the L1 observer Lambda image."
      value       = module.ecr.repository_urls[local.ecr_l1_observer_repo]
    }
    "shared/ecr/oxide-resolver-service-uri" = {
      description = "ECR repo URI for the resolver-service image."
      value       = module.ecr.repository_urls[local.ecr_resolver_service_repo]
    }
    "shared/ecr/oxide-relayer-uri" = {
      description = "ECR repo URI for the relayer image."
      value       = module.ecr.repository_urls[local.ecr_relayer_repo]
    }

    "shared/deployment-env-manifest-bucket" = {
      description = "S3 bucket hosting <deployment-env>.v4.json behind CloudFront."
      value       = module.deployment_env_manifest_bucket.bucket_id
    }
    "shared/deployment-env-manifest-cloudfront-id" = {
      description = "CloudFront distribution fronting the deployment-env manifest bucket. Invalidate after writing <deployment-env>.v4.json."
      value       = module.deployment_env_manifest_bucket.cloudfront_distribution_id
    }
    "shared/deployment-env-manifest-url" = {
      description = "Public URL of the deployment-env manifest document (schema 4). Every consumer reads it: the relayer hosts, the L1 observer, the wallet profiles."
      value       = "${trimsuffix(module.deployment_env_manifest_bucket.site_url, "/")}/${local.deployment_env_manifest_key}"
    }

    "shared/tee-host/instance-profile-arn" = {
      description = "Instance profile the fleet's launch template passes to every TEE host."
      value       = module.tee_host.instance_profile_arn
    }
    "shared/tee-host/role-arn" = {
      description = "TEE host EC2 role ARN. The deploy role's iam:PassRole is scoped to this."
      value       = module.tee_host.host_role_arn
    }

    "shared/svc-host/launch-template-id" = {
      description = "Service host launch template ID. The per-env service deploy's RunInstances launches the svc host from this."
      value       = module.service_host.launch_template_id
    }
    "shared/svc-host/security-group-id" = {
      description = "Security group for launched service hosts."
      value       = module.service_host.security_group_id
    }
    "shared/svc-host/instance-profile-arn" = {
      description = "Instance profile the per-env service deploy passes at RunInstances time."
      value       = module.service_host.instance_profile_arn
    }
    "shared/svc-host/eip-allocation-id" = {
      description = "Allocation ID of the service host's stable EIP. The per-env service deploy associates it to the launched instance; account-service is reached at this IP."
      value       = aws_eip.svc_host.id
    }

    "shared/relayer-host/launch-template-id" = {
      description = "Relayer host launch template ID. The per-version relayer step's RunInstances launches one host per version from this."
      value       = module.relayer_host.launch_template_id
    }
    "shared/relayer-host/security-group-id" = {
      description = "Security group for launched relayer hosts (egress only)."
      value       = module.relayer_host.security_group_id
    }
    "shared/relayer-host/instance-profile-arn" = {
      description = "Instance profile the per-version relayer step passes at RunInstances time."
      value       = module.relayer_host.instance_profile_arn
    }
    "shared/relayer-host/role-arn" = {
      description = "Relayer EC2 host role ARN. The deploy role's iam:PassRole is scoped to this."
      value       = module.relayer_host.host_role_arn
    }

    "shared/ecr/oxide-tee-router-uri" = {
      description = "ECR repo URI for the TEE fleet router image."
      value       = module.ecr.repository_urls[local.ecr_tee_router_repo]
    }
    "shared/ecr/oxide-tee-registrar-uri" = {
      description = "ECR repo URI for the TEE fleet registrar Lambda image."
      value       = module.ecr.repository_urls[local.ecr_tee_registrar_repo]
    }
    "shared/fleet/eif-bucket" = {
      description = "S3 bucket for locally-built EIF artifacts. Fleet hosts pull their EIF from here at boot."
      value       = module.tee_fleet.eif_bucket_id
    }
    "shared/fleet/ecs-cluster" = {
      description = "ECS cluster name the per-version fleet router services run on."
      value       = module.tee_fleet.ecs_cluster_name
    }
    "shared/fleet/cloudmap-namespace-id" = {
      description = "Cloud Map HTTP namespace id. The per-version deploy creates its tee-<version> service inside it."
      value       = module.tee_fleet.cloudmap_namespace_id
    }
    "shared/fleet/cloudmap-namespace-name" = {
      description = "Cloud Map HTTP namespace name, the router's DiscoverInstances scope."
      value       = module.tee_fleet.cloudmap_namespace_name
    }
    "shared/fleet/alb-security-group-id" = {
      description = "Security group the per-version fleet ALBs attach."
      value       = module.tee_fleet.alb_security_group_id
    }
    "shared/fleet/router-security-group-id" = {
      description = "Security group the per-version fleet router tasks attach."
      value       = module.tee_fleet.router_security_group_id
    }
    "shared/fleet/router-task-role-arn" = {
      description = "Router ECS task role ARN, passed in each version's task definition."
      value       = module.tee_fleet.router_task_role_arn
    }
    "shared/fleet/router-execution-role-arn" = {
      description = "Router ECS execution role ARN (ECR pull + awslogs)."
      value       = module.tee_fleet.router_execution_role_arn
    }
    "shared/fleet/registrar-role-arn" = {
      description = "Registrar Lambda role ARN, passed at CreateFunction time."
      value       = module.tee_fleet.registrar_role_arn
    }
    "shared/fleet/subnet-ids" = {
      description = "Comma-joined public subnet ids the per-version ALB and router tasks spread across."
      value       = join(",", module.tee_fleet.subnet_ids)
    }
    "shared/fleet/private-subnet-ids" = {
      description = "Comma-joined private subnet ids the fleet ASG and registrar Lambda live in. No public IPs; egress via the NAT gateway."
      value       = join(",", module.tee_fleet.private_subnet_ids)
    }
    "shared/fleet/registrar-security-group-id" = {
      description = "Security group for the registrar Lambda's ENIs, passed in the function's VpcConfig."
      value       = module.tee_fleet.registrar_security_group_id
    }
    "shared/fleet/host-security-group-id" = {
      description = "Security group the per-version fleet launch template attaches. Ingress only from the router and the registrar."
      value       = module.tee_fleet.host_security_group_id
    }
    "shared/fleet/nat-public-ip" = {
      description = "Elastic IP the fleet's private tier egresses from. Allow-list it on any L1 RPC / node provider that filters by source."
      value       = module.tee_fleet.nat_public_ip
    }
    "shared/fleet/alarms-topic-arn" = {
      description = "SNS topic ARN the per-version fleet alarms publish to."
      value       = module.tee_fleet.alarms_topic_arn
    }
    "shared/fleet/alert-tee-unavailable-minutes" = {
      description = "Minutes without a healthy, non-draining TEE that make the per-version availability alarm active."
      value       = tostring(var.alert_thresholds.tee_unavailable_minutes)
    }
    "shared/fleet/alert-tee-failure-count" = {
      description = "TEE target 5xx responses in one evaluation window that make the per-version failure alarm active."
      value       = tostring(var.alert_thresholds.tee_failure_count)
    }
    "shared/fleet/alert-tee-failure-window-minutes" = {
      description = "Evaluation window in minutes for the per-version TEE target 5xx alarm."
      value       = tostring(var.alert_thresholds.tee_failure_window_minutes)
    }
    "shared/fleet/web-acl-arn" = {
      description = "Regional WAF Web ACL ARN. The per-version deploy associates it with the ALB it creates. The geo-block rule is empty unless tee_fleet_geo_blocked_countries is set."
      value       = module.tee_fleet.web_acl_arn
    }
    "shared/tee-host/ami" = {
      description = "Baked TEE host AMI id (Image Builder, host toolchain pre-installed). Per-version launch templates launch hosts from it."
      value       = module.tee_fleet.host_ami_id
    }
    "shared/resolver-service-url" = {
      description = "Public HTTPS base URL for the ENS CCIP gateway, and so the URL the on-chain resolver record points at. The CloudFront domain that fronts the API Gateway, so viewers hit the WAF-protected edge. No path/trailing slash."
      value       = module.resolver_gateway.api_endpoint
    }

    "shared/resolver-gateway/api-endpoint-url" = {
      description = "Internal API Gateway HTTPS base URL, which does not go through CloudFront."
      value       = module.resolver_gateway.api_origin_endpoint
    }
    "shared/resolver-gateway/api-execution-arn" = {
      description = "API execution ARN. The deploy scopes the gateway's invoke permission to <this>/*/*."
      value       = module.resolver_gateway.api_execution_arn
    }
    "shared/resolver-gateway/function-name" = {
      description = "Name the deploy creates/updates the gateway Lambda function under."
      value       = module.resolver_gateway.function_name
    }
    "shared/resolver-gateway/execution-role-arn" = {
      description = "Gateway execution role ARN. The deploy passes this at CreateFunction time."
      value       = module.resolver_gateway.execution_role_arn
    }
    "shared/resolver-gateway/security-group-id" = {
      description = "Security group the gateway's ENIs attach to. Admitted by the resolver store and cache."
      value       = module.resolver_gateway.security_group_id
    }
    "shared/resolver-gateway/subnet-ids" = {
      description = "Private subnets the gateway's ENIs attach to (comma-separated)."
      value       = join(",", module.resolver_vpc.private_subnet_ids)
    }
    "shared/resolver-gateway/reserved-concurrency" = {
      description = "Reserved concurrency the deploy puts on the gateway function. The primary spend cap."
      value       = tostring(var.resolver_gateway_reserved_concurrency)
    }
    "shared/l1-observer/function-name" = {
      description = "Name of the scheduled L1 observer Lambda."
      value       = module.l1_observer.function_name
    }
    "shared/l1-observer/execution-role-arn" = {
      description = "Execution role for the scheduled L1 observer Lambda."
      value       = module.l1_observer.execution_role_arn
    }
    "shared/l1-observer/security-group-id" = {
      description = "Security group for the L1 observer Lambda ENIs."
      value       = module.l1_observer.security_group_id
    }
    "shared/l1-observer/subnet-ids" = {
      description = "Private subnet IDs for the L1 observer Lambda, comma-separated."
      value       = join(",", module.tee_fleet.private_subnet_ids)
    }
    "shared/l1-observer/state-bucket" = {
      description = "S3 bucket that holds the SIPA sweep rows of the L1 observer."
      value       = module.l1_observer.state_bucket_name
    }
    "shared/resolver-gateway/provisioned-concurrency" = {
      description = "Provisioned concurrency (N) the deploy allocates on the served version after alias cutover. See resolver_gateway.md."
      value       = tostring(var.resolver_gateway_provisioned_concurrency)
    }
    "shared/resolver-db/proxy-endpoint" = {
      description = "RDS Proxy hostname for the resolver store. Clients never connect to the instance directly."
      value       = module.resolver_db.proxy_endpoint
    }
    "shared/resolver-cache/endpoint" = {
      description = "Primary endpoint of the resolver rate-limiter cache."
      value       = module.resolver_cache.endpoint
    }
    "shared/account-service-url" = {
      description = "Public base URL for account-service. Plain HTTP on the host's stable EIP — testnet-only (no TLS, no real value at stake)."
      value       = "http://${aws_eip.svc_host.public_ip}:${local.account_service_port}"
    }

    "shared/deploy-role-arn" = {
      description = "Scoped per-version deploy role ARN. The oxide repo's per-version deploy workflow assumes this."
      value       = local.deploy_role_arn
    }

    "shared/otel/collector-endpoint" = {
      description = "Full OTLP/HTTP metrics URL of the env's private OTel collector. Set OTEL_EXPORTER_OTLP_METRICS_ENDPOINT to this verbatim. Resolvable only inside the default VPC and the peered resolver VPC."
      value       = module.otel_collector.metrics_endpoint_url
    }
  }
}


data "aws_iam_policy_document" "service_runtime" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [module.l1_rpc_url.arn, module.aztec_node_api_key.arn, module.domain_owner_key.arn, module.pimlico_api_key.arn, module.paymaster_signer_key.arn, module.bundler_key.arn, module.resolver_circuit_key.arn, aws_secretsmanager_secret.resolver_db_url.arn, aws_secretsmanager_secret.resolver_redis_url.arn]
  }
  statement {
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${var.account_id}:parameter${local.ssm_path_prefix}/versions/*/l2-resolver-account-secret"]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [module.app_kms.arn]
  }
}
resource "aws_iam_role_policy" "service_runtime" {
  name   = "desired-runtime"
  role   = module.service_host.host_role_name
  policy = data.aws_iam_policy_document.service_runtime.json
}

data "aws_iam_policy_document" "relayer_runtime" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [module.l1_rpc_url.arn, module.aztec_node_api_key.arn]
  }
  statement {
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${var.account_id}:parameter${local.ssm_path_prefix}/versions/*/relayer-key"]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [module.app_kms.arn]
  }
}
resource "aws_iam_role_policy" "relayer_runtime" {
  name   = "desired-runtime"
  role   = module.relayer_host.host_role_name
  policy = data.aws_iam_policy_document.relayer_runtime.json
}
