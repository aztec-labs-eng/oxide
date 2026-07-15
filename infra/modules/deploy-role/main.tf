terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# The scoped per-version deploy role. This is the role the oxide repo's
# per-version deploy workflow assumes via GitHub OIDC to stand up a
# (portal, L2 token, enclave) tuple. It is deliberately NOT PowerUserAccess and
# NOT terraform-admin:
#
#   - It can read the deployer key + L1 RPC URL from Secrets Manager, push the
#     two enclave images to ECR, launch a Nitro host from the shared launch
#     template (RunInstances + a tightly-scoped PassRole on the host role),
#     drive the host over SSM Run Command, read/write the lane's SSM params,
#     and sync + invalidate the env-registry / static-site CloudFront origins.
#   - It can never mutate IAM. A permissions boundary attached to the role caps
#     its effective permissions to the deploy service set and explicitly denies
#     every IAM write action, so even a future over-broad inline policy cannot
#     let a deploy mint or alter a role.
#
# Blast radius is bounded by the permissions boundary below, not by per-statement
# action/resource constraints: several deploy actions require resource "*" by AWS
# design (ecr:GetAuthorizationToken, the ec2/ssm Describe* family), so the
# boundary is the real ceiling.

locals {
  ssm_param_arn  = "arn:aws:ssm:${var.region}:${var.account_id}:parameter${var.ssm_path_prefix}/*"
  secrets_arn    = "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:${var.secrets_name_prefix}/*"
  run_doc_arn    = "arn:aws:ssm:${var.region}::document/AWS-RunShellScript"
  instance_arn   = "arn:aws:ec2:${var.region}:${var.account_id}:instance/*"
  volume_arn     = "arn:aws:ec2:${var.region}:${var.account_id}:volume/*"
  eni_arn        = "arn:aws:ec2:${var.region}:${var.account_id}:network-interface/*"
  sg_arn         = "arn:aws:ec2:${var.region}:${var.account_id}:security-group/*"
  subnet_arn     = "arn:aws:ec2:${var.region}:${var.account_id}:subnet/*"
  keypair_arn    = "arn:aws:ec2:${var.region}:${var.account_id}:key-pair/*"
  image_arn      = "arn:aws:ec2:${var.region}::image/*"
  s3_object_arns = [for arn in local.bucket_arns : "${arn}/*"]
  bucket_arns    = concat([var.registry_bucket_arn], var.static_site_bucket_arns)
}

# The role + its GitHub-OIDC trust are built by the shared github-oidc module (see
# the `module "oidc"` call at the bottom); this module layers on the bespoke
# permissions boundary + inline policies the deploy role needs.

# ---------- Permissions boundary ----------

data "aws_iam_policy_document" "boundary" {
  # Ceiling: the deploy role may only ever touch this service set, regardless of
  # what its own inline policies say.
  statement {
    sid    = "DeployServiceCeiling"
    effect = "Allow"
    actions = [
      "s3:*",
      "ecr:*",
      "ssm:*",
      "ec2:*",
      "secretsmanager:*",
      "cloudfront:*",
      "kms:*",
      "logs:*",
      "sts:GetCallerIdentity",
      "iam:PassRole",
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:GetInstanceProfile",
    ]
    resources = ["*"]
  }

  # Floor: no IAM mutation, no org/account control — ever. This is the invariant
  # that keeps a deploy from minting or widening a role.
  statement {
    sid    = "DenyIamAndOrgWrites"
    effect = "Deny"
    actions = [
      "iam:CreateRole",
      "iam:DeleteRole",
      "iam:UpdateRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:AttachRolePolicy",
      "iam:DetachRolePolicy",
      "iam:PutRolePolicy",
      "iam:DeleteRolePolicy",
      "iam:PutRolePermissionsBoundary",
      "iam:DeleteRolePermissionsBoundary",
      "iam:CreatePolicy",
      "iam:DeletePolicy",
      "iam:CreatePolicyVersion",
      "iam:DeletePolicyVersion",
      "iam:CreateUser",
      "iam:DeleteUser",
      "iam:CreateAccessKey",
      "iam:PutUserPolicy",
      "iam:AttachUserPolicy",
      "iam:CreateInstanceProfile",
      "iam:DeleteInstanceProfile",
      "iam:AddRoleToInstanceProfile",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:CreateOpenIDConnectProvider",
      "iam:DeleteOpenIDConnectProvider",
      "organizations:*",
      "account:*",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "boundary" {
  name        = "oxide-${var.name}-boundary"
  description = "Permissions boundary for the oxide ${var.name} role. Caps effective permissions to the deploy service set and denies all IAM mutation."
  policy      = data.aws_iam_policy_document.boundary.json
  tags        = var.tags
}

# ---------- Inline policy: artifacts (ECR, S3, CloudFront, Secrets, SSM params, KMS) ----------

data "aws_iam_policy_document" "artifacts" {
  statement {
    sid       = "EcrAuth"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"] # AWS requires "*" for the token endpoint.
  }

  statement {
    sid    = "EcrReadWrite"
    effect = "Allow"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchGetImage",
      "ecr:DescribeImages",
      "ecr:DescribeRepositories",
      "ecr:ListImages",
      "ecr:InitiateLayerUpload",
      "ecr:UploadLayerPart",
      "ecr:CompleteLayerUpload",
      "ecr:PutImage",
    ]
    resources = var.ecr_repository_arns
  }

  statement {
    sid    = "S3ObjectSync"
    effect = "Allow"
    actions = [
      "s3:PutObject",
      "s3:GetObject",
      "s3:DeleteObject",
    ]
    resources = local.s3_object_arns
  }

  statement {
    sid       = "S3ListBuckets"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = local.bucket_arns
  }

  statement {
    sid       = "CloudFrontInvalidate"
    effect    = "Allow"
    actions   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
    resources = var.cloudfront_distribution_arns
  }

  statement {
    sid       = "SecretsRead"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [local.secrets_arn]
  }

  statement {
    sid    = "SsmParams"
    effect = "Allow"
    actions = [
      "ssm:GetParameter",
      "ssm:GetParameters",
      "ssm:GetParametersByPath",
      "ssm:PutParameter",
      "ssm:DeleteParameter",
      "ssm:AddTagsToResource",
      "ssm:ListTagsForResource",
    ]
    resources = [local.ssm_param_arn]
  }

  statement {
    sid    = "KmsUse"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:Encrypt",
      "kms:GenerateDataKey",
      "kms:DescribeKey",
    ]
    resources = [var.kms_key_arn]
  }

  statement {
    sid       = "KmsGrantForEbs"
    effect    = "Allow"
    actions   = ["kms:CreateGrant"]
    resources = [var.kms_key_arn]
    condition {
      test     = "Bool"
      variable = "kms:GrantIsForAWSResource"
      values   = ["true"]
    }
  }
}

# ---------- Inline policy: compute (SSM Run Command, EC2 host launch, PassRole) ----------

data "aws_iam_policy_document" "compute" {
  statement {
    sid       = "SsmSendCommandDocument"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = [local.run_doc_arn]
  }

  statement {
    sid       = "SsmSendCommandToHosts"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = [local.instance_arn]
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/oxide:tier"
      values   = ["tee-host", "svc-host", "relayer-host"]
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
    resources = concat(
      [
        var.launch_template_arn,
        local.instance_arn,
        local.volume_arn,
        local.eni_arn,
        local.sg_arn,
        local.subnet_arn,
        local.keypair_arn,
        local.image_arn,
      ],
      var.service_launch_template_arn != "" ? [var.service_launch_template_arn] : [],
      var.relayer_launch_template_arn != "" ? [var.relayer_launch_template_arn] : [],
    )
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
      "ec2:DescribeKeyPairs",
      "ec2:DescribeAddresses",
      "ec2:DescribeTags",
    ]
    resources = ["*"] # EC2 Describe* APIs do not support resource-level scoping.
  }

  statement {
    sid       = "Ec2TagOnCreate"
    effect    = "Allow"
    actions   = ["ec2:CreateTags"]
    resources = [local.instance_arn, local.volume_arn, local.eni_arn]
    condition {
      test     = "StringEquals"
      variable = "ec2:CreateAction"
      values   = ["RunInstances"]
    }
  }

  statement {
    sid    = "Ec2ManageTaggedHosts"
    effect = "Allow"
    actions = [
      "ec2:TerminateInstances",
      "ec2:StopInstances",
      "ec2:StartInstances",
    ]
    resources = [local.instance_arn]
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/oxide:tier"
      values   = ["tee-host", "svc-host", "relayer-host"]
    }
  }

  statement {
    sid    = "Ec2ElasticIps"
    effect = "Allow"
    actions = [
      "ec2:AllocateAddress",
      "ec2:AssociateAddress",
      "ec2:DisassociateAddress",
      "ec2:ReleaseAddress",
    ]
    resources = ["*"] # EIP APIs are largely non-resource-scopable; the boundary keeps this in ec2.
  }

  statement {
    sid     = "PassHostRole"
    effect  = "Allow"
    actions = ["iam:PassRole"]
    resources = concat(
      [var.host_role_arn],
      var.service_host_role_arn != "" ? [var.service_host_role_arn] : [],
      var.relayer_host_role_arn != "" ? [var.relayer_host_role_arn] : [],
    )
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ec2.amazonaws.com"]
    }
  }
}

# ---------- Role + trust + inline policies, via the shared github-oidc module ----------

# The role name (oxide-<name>), the GitHub-OIDC trust (scoped subjects, wildcard-
# tail rejection), and the two inline policies above are all minted by github-oidc.
# This module supplies the boundary (passed as permissions_boundary) and the inline
# policy documents; everything IAM-shaped lives in one place.
module "oidc" {
  source       = "../github-oidc"
  account_id   = var.account_id
  provider_arn = var.oidc_provider_arn

  roles = {
    (var.name) = {
      description          = var.description
      subject_patterns     = var.subject_patterns
      max_session_seconds  = var.max_session_seconds
      permissions_boundary = aws_iam_policy.boundary.arn
      inline_policies = {
        artifacts = data.aws_iam_policy_document.artifacts.json
        compute   = data.aws_iam_policy_document.compute.json
      }
    }
  }
}

# Preserve the live role + inline policies across the move into github-oidc — the
# role name (oxide-deploy) is unchanged, so this is a state rename, not a replace.
# The key is the single instantiated role ("deploy"); this module has one consumer.
moved {
  from = aws_iam_role.this
  to   = module.oidc.aws_iam_role.this["deploy"]
}
moved {
  from = aws_iam_role_policy.artifacts
  to   = module.oidc.aws_iam_role_policy.inline["deploy:artifacts"]
}
moved {
  from = aws_iam_role_policy.compute
  to   = module.oidc.aws_iam_role_policy.inline["deploy:compute"]
}
