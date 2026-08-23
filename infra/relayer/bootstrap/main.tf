# The relayer's account bootstrap. Do not carve this into stacks to match the other trees — nothing
# here is slow enough to hold a lock, and the grants reach the launch template and the host role as
# direct references rather than through SSM handles. README.md has the argument.

locals {
  kms_alias    = "alias/oxide-relayer-${var.env_name}"
  repo_full    = "${var.github_owner}/${var.oxide_repo}"
  host_name    = "relayer-${var.env_name}"
  ecr_repo     = "oxide-relayer"
  state_bucket = "oxide-infra-tfstate-${local.account_id}"

  # The relayer's own space. `relayer/versions/<v>/relayer-key` is the version's L1 signer: the
  # relayer is version-scoped (two versions run side by side through a migration) but it is its own
  # deployable, so its per-version inputs sit here and not in the protocol's version space.
  ssm_prefix     = "/oxide/${var.env_name}/relayer"
  secrets_prefix = "oxide/${var.env_name}/relayer"

  # What the relayer reads out of the protocol. Named one by one rather than as a version-space
  # wildcard: `/oxide/<env>/versions/*` also holds the L2 account secrets and the fee-juice claim
  # secrets, and the relayer has no business with either.
  protocol_version_keys = [
    "deposit-subsidy-manager",
    "withdrawal-subsidy-manager",
    "operation-executor",
    "aztec-node-url",
    "portal",
    "deployment-start-checkpoint",
  ]
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

# The relayer's CMK: its image repository and its hosts' root volumes. It does not cover the version
# signer — that is an SSM SecureString under `alias/aws/ssm`, like every other SecureString here.
module "kms" {
  source                  = "../../modules/kms-key"
  description             = "Customer-managed KMS key for the oxide ${var.env_name} relayer (ECR, EBS)."
  deletion_window_in_days = var.ephemeral ? 7 : 30
  alias                   = local.kms_alias
}

module "ecr" {
  source = "../../modules/oxide-ecr"
  repositories = {
    (local.ecr_repo) = { description = "relayer image: SIPA deposit sweeper + tipped withdrawal processor." }
  }
  kms_key_arn  = module.kms.arn
  force_delete = var.ephemeral
}

# The relayer's one seeded input. It lived at the protocol's prefix, where nothing read it — this step is
# its only reader — so the protocol granted two roles on a secret neither of them wants.
module "prover_node_url" {
  source                  = "../../modules/secrets"
  name                    = "${local.secrets_prefix}/prover-node-url"
  description             = "Optional ProverNode RPC endpoint, for the relayer's early withdrawal proofs. Populated out of band."
  kms_key_arn             = module.kms.arn
  allowed_reader_arns     = [module.deploy_oidc.role_arns["relayer-deploy"]]
  recovery_window_in_days = var.ephemeral ? 0 : 30
}

# The host substrate: launch template, security group, host role and instance profile, in the
# account's default VPC. The relayer is egress-only — no inbound port, no EIP, no load balancer — so
# a VPC of its own would buy a NAT gateway for one small instance and no isolation it needs.
module "host" {
  source                 = "../../modules/relayer-host"
  name                   = local.host_name
  deployment_env_name    = var.env_name
  region                 = local.region
  instance_type          = var.host_instance_type
  root_volume_kms_key_id = module.kms.arn
}

# ---------- The relayer's deploy role ----------
#
# Its ceiling. Much narrower than the protocol's: the relayer runs no fleet, no Lambda, no CDN and no
# database, and it creates no IAM.
module "deploy_boundary" {
  source     = "../../modules/deploy-boundary"
  name       = "oxide-relayer-deploy-boundary"
  deployable = "oxide relayer"

  ceiling_actions = [
    "s3:*",
    "ecr:*",
    "ssm:*",
    "ec2:*",
    "secretsmanager:GetSecretValue",
    "secretsmanager:DescribeSecret",
    "kms:*",
    "logs:*",
    "cloudwatch:*",
    "sts:GetCallerIdentity",
    "iam:PassRole",
    "iam:GetRole",
    "iam:GetRolePolicy",
    "iam:ListRolePolicies",
    "iam:GetInstanceProfile",
  ]
}

# Artifacts: the image, the key that encrypts it, and this tree's own Terraform state.
data "aws_iam_policy_document" "artifacts" {
  statement {
    sid       = "EcrAuth"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"] # AWS requires "*" for the token endpoint.
  }

  statement {
    sid    = "EcrRelayerRepository"
    effect = "Allow"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:DescribeRepositories",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:ListImages",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [module.ecr.repository_arns[local.ecr_repo]]
  }

  statement {
    sid    = "RelayerCmk"
    effect = "Allow"
    actions = [
      "kms:Encrypt",
      "kms:Decrypt",
      "kms:ReEncrypt*",
      "kms:GenerateDataKey*",
      "kms:DescribeKey",
      "kms:CreateGrant",
    ]
    resources = [module.kms.arn]
  }

  statement {
    sid       = "TerraformStateObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["arn:aws:s3:::${local.state_bucket}/oxide-relayer/${var.env_name}/*"]
  }

  statement {
    sid       = "TerraformStateBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation", "s3:GetBucketVersioning"]
    resources = ["arn:aws:s3:::${local.state_bucket}"]
  }
}

# Compute: launch one host per version from this template, stage the image onto it over SSM Run
# Command, and terminate it with the version.
data "aws_iam_policy_document" "compute" {
  statement {
    sid       = "SsmSendCommandDocument"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:aws:ssm:${local.region}::document/AWS-RunShellScript"]
  }

  statement {
    sid       = "SsmSendCommandToRelayerHosts"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:aws:ec2:${local.region}:${local.account_id}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/oxide:tier"
      values   = ["relayer-host"]
    }
  }

  statement {
    sid    = "SsmCommandStatus"
    effect = "Allow"
    actions = [
      "ssm:GetCommandInvocation",
      "ssm:ListCommandInvocations",
      "ssm:ListCommands",
      "ssm:DescribeInstanceInformation",
    ]
    resources = ["*"] # SSM command-status APIs do not support resource-level scoping.
  }

  statement {
    sid     = "Ec2RunInstances"
    effect  = "Allow"
    actions = ["ec2:RunInstances"]
    resources = [
      "arn:aws:ec2:${local.region}:${local.account_id}:instance/*",
      "arn:aws:ec2:${local.region}:${local.account_id}:volume/*",
      "arn:aws:ec2:${local.region}:${local.account_id}:network-interface/*",
      "arn:aws:ec2:${local.region}:${local.account_id}:security-group/*",
      "arn:aws:ec2:${local.region}:${local.account_id}:subnet/*",
      "arn:aws:ec2:${local.region}::image/*",
      module.host.launch_template_arn,
    ]
  }

  statement {
    sid    = "Ec2Describe"
    effect = "Allow"
    actions = [
      "ec2:DescribeInstances",
      "ec2:DescribeInstanceStatus",
      "ec2:DescribeLaunchTemplates",
      "ec2:DescribeLaunchTemplateVersions",
      "ec2:DescribeImages",
      "ec2:DescribeSubnets",
      "ec2:DescribeSecurityGroups",
      "ec2:DescribeVpcs",
      "ec2:DescribeTags",
    ]
    resources = ["*"] # EC2 Describe* APIs do not support resource-level scoping.
  }

  statement {
    sid     = "Ec2TagOnCreate"
    effect  = "Allow"
    actions = ["ec2:CreateTags"]
    resources = [
      "arn:aws:ec2:${local.region}:${local.account_id}:instance/*",
      "arn:aws:ec2:${local.region}:${local.account_id}:volume/*",
      "arn:aws:ec2:${local.region}:${local.account_id}:network-interface/*",
    ]
    condition {
      test     = "StringEquals"
      variable = "ec2:CreateAction"
      values   = ["RunInstances"]
    }
  }

  statement {
    sid       = "Ec2ManageRelayerHosts"
    effect    = "Allow"
    actions   = ["ec2:TerminateInstances", "ec2:StopInstances", "ec2:StartInstances"]
    resources = ["arn:aws:ec2:${local.region}:${local.account_id}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/oxide:tier"
      values   = ["relayer-host"]
    }
  }

  statement {
    sid       = "PassRelayerHostRole"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [module.host.host_role_arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ec2.amazonaws.com"]
    }
  }
}

# State: everything under the relayer's own prefix, plus the handful of protocol facts the relayer
# takes as inputs. The inputs are reads, and each is named — this is the seam, written out.
data "aws_iam_policy_document" "state" {
  statement {
    sid    = "RelayerParameters"
    effect = "Allow"
    actions = [
      "ssm:GetParameter",
      "ssm:GetParameters",
      "ssm:GetParametersByPath",
      "ssm:PutParameter",
      "ssm:DeleteParameter",
      "ssm:DescribeParameters",
    ]
    resources = ["arn:aws:ssm:${local.region}:${local.account_id}:parameter${local.ssm_prefix}/*"]
  }

  statement {
    sid     = "ProtocolInputParameters"
    effect  = "Allow"
    actions = ["ssm:GetParameter", "ssm:GetParameters"]
    resources = concat(
      [
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/l1/chain-id",
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/shared/env-manifest-url",
      ],
      [
        for key in local.protocol_version_keys :
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/versions/*/${key}"
      ],
    )
  }

  # The L1 RPC is genuinely shared — every tree reads it — so it stays a protocol input. The ProverNode URL
  # is this tree's own secret, declared above.
  statement {
    sid     = "ProtocolInputSecrets"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [
      "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:oxide/${var.env_name}/l1-rpc-url-*",
    ]
  }

  statement {
    sid       = "OwnSecrets"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = ["arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:${local.secrets_prefix}/*"]
  }

  # The version signer is a SecureString with no KeyId, so it decrypts under the account's
  # AWS-managed SSM key. Scoped by the ViaService condition: this grants SSM, not KMS at large.
  statement {
    sid       = "AwsManagedSsmKey"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["ssm.${local.region}.amazonaws.com"]
    }
  }
}

module "deploy_oidc" {
  source       = "../../modules/github-oidc"
  account_id   = local.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo
  provider_arn = data.aws_iam_openid_connect_provider.github.arn

  roles = {
    relayer-deploy = {
      description          = "Scoped relayer deploy role for ${var.env_name}."
      subject_patterns     = ["repo:${local.repo_full}:environment:${var.env_name}"]
      max_session_seconds  = 21600
      permissions_boundary = module.deploy_boundary.arn
      inline_policies = {
        artifacts = data.aws_iam_policy_document.artifacts.json
        compute   = data.aws_iam_policy_document.compute.json
        state     = data.aws_iam_policy_document.state.json
      }
    }
  }
}

module "relayer_config" {
  source   = "../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "relayer/ecr/${local.ecr_repo}-uri" = { description = "ECR repository URI for ${local.ecr_repo}.", value = module.ecr.repository_urls[local.ecr_repo] }
    "relayer/kms-key-arn"               = { description = "Relayer CMK ARN.", value = module.kms.arn }
    "relayer/kms-alias"                 = { description = "Relayer CMK alias.", value = module.kms.alias_name }
    "relayer/deploy-role-arn"           = { description = "Relayer deploy role ARN.", value = module.deploy_oidc.role_arns["relayer-deploy"] }
    "relayer/host/launch-template-id"   = { description = "Relayer launch template.", value = module.host.launch_template_id }
    "relayer/host/security-group-id"    = { description = "Relayer security group.", value = module.host.security_group_id }
    "relayer/host/instance-profile-arn" = { description = "Relayer instance profile.", value = module.host.instance_profile_arn }
    "relayer/host/role-arn"             = { description = "Relayer host role.", value = module.host.host_role_arn }
  }
}

output "relayer_kms_key_arn" {
  value = module.kms.arn
}

output "relayer_deploy_role_arn" {
  value = module.deploy_oidc.role_arns["relayer-deploy"]
}

output "relayer_launch_template_id" {
  value = module.host.launch_template_id
}
