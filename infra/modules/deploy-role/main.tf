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
#     and publish the deployment-env manifest and invalidate its CloudFront distribution.
#   - It can never create or alter a customer-managed IAM identity or policy. A
#     permissions boundary attached to the role caps its effective permissions to
#     the deploy service set and denies every IAM write action but
#     iam:CreateServiceLinkedRole, which the boundary admits for the three fleet
#     services named below. Even a future over-broad inline policy cannot let a
#     deploy mint or alter a customer-managed role.
#
# Blast radius is bounded by the permissions boundary below, not by per-statement
# action/resource constraints: several deploy actions require resource "*" by AWS
# design (ecr:GetAuthorizationToken, the ec2/ssm Describe* family), so the
# boundary is the real ceiling.

locals {
  ssm_param_arn = "arn:aws:ssm:${var.region}:${var.account_id}:parameter${var.ssm_path_prefix}/*"
  secrets_arn   = "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:${var.secrets_name_prefix}/*"
  run_doc_arn   = "arn:aws:ssm:${var.region}::document/AWS-RunShellScript"
  instance_arn  = "arn:aws:ec2:${var.region}:${var.account_id}:instance/*"
  volume_arn    = "arn:aws:ec2:${var.region}:${var.account_id}:volume/*"
  eni_arn       = "arn:aws:ec2:${var.region}:${var.account_id}:network-interface/*"
  sg_arn        = "arn:aws:ec2:${var.region}:${var.account_id}:security-group/*"
  subnet_arn    = "arn:aws:ec2:${var.region}:${var.account_id}:subnet/*"
  keypair_arn   = "arn:aws:ec2:${var.region}:${var.account_id}:key-pair/*"
  image_arn     = "arn:aws:ec2:${var.region}::image/*"

  launch_tpl_arn = "arn:aws:ec2:${var.region}:${var.account_id}:launch-template/*"
  asg_arn        = "arn:aws:autoscaling:${var.region}:${var.account_id}:autoScalingGroup:*:autoScalingGroupName/oxide-tee-*"
  lambda_arn     = "arn:aws:lambda:${var.region}:${var.account_id}:function:oxide-tee-*"
  events_arn     = "arn:aws:events:${var.region}:${var.account_id}:rule/oxide-tee-*"
  alarm_arn      = "arn:aws:cloudwatch:${var.region}:${var.account_id}:alarm:oxide-tee-*"
  slr_arn        = "arn:aws:iam::${var.account_id}:role/aws-service-role/*"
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
      "lambda:*",
      "sts:GetCallerIdentity",
      "iam:PassRole",
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:GetInstanceProfile",
      # TEE fleet services (per-version ASG + ALB + router ECS service + registrar Lambda +
      # lifecycle-hook EventBridge rule + Cloud Map service). iam:CreateServiceLinkedRole is the one
      # IAM write admitted through the ceiling: AWS auto-creates the ecs/elb/autoscaling
      # service-linked roles on first use, and the inline grant below pins the exact services.
      "autoscaling:*",
      "elasticloadbalancing:*",
      # Per-version fleet alarms (infra/version/alarms.tf, 04-register). The inline grant below pins
      # the oxide-tee-* alarm names.
      "cloudwatch:*",
      # Per-version ALB attaches the fleet Web ACL (fleet_infra.ts:ensureWebAclAssociation). Read + attach
      # only; Web ACL create/delete stays in terraform and never runs under this role.
      "wafv2:AssociateWebACL",
      "wafv2:DisassociateWebACL",
      "wafv2:GetWebACLForResource",
      "ecs:*",
      "lambda:*",
      "events:*",
      "servicediscovery:*",
      # Cloud Map register/deregister manages Route 53 health checks with the caller's credentials,
      # even for custom-health services in HTTP namespaces.
      "route53:CreateHealthCheck",
      "route53:GetHealthCheck",
      "route53:UpdateHealthCheck",
      "route53:DeleteHealthCheck",
      "iam:CreateServiceLinkedRole",
    ]
    resources = ["*"]
  }

  dynamic "statement" {
    for_each = var.fleet_route53_zone_arn == "" ? [] : [var.fleet_route53_zone_arn]
    iterator = fleet_zone

    content {
      sid    = "FleetDnsRecords"
      effect = "Allow"
      actions = [
        "route53:ChangeResourceRecordSets",
        "route53:ListResourceRecordSets",
      ]
      resources = [fleet_zone.value]
    }
  }

  # Floor: no org/account control, and no IAM mutation but the
  # iam:CreateServiceLinkedRole admitted above. This is the invariant that keeps
  # a deploy from minting or widening a customer-managed role.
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

data "aws_iam_policy_document" "state" {
  count = var.fleet_enabled ? 1 : 0

  # The per-version Terraform state (infra/version): one object per version under the env prefix and
  # its S3 lockfile beside it, in the oxide-infra state bucket the bootstrap owns.
  statement {
    sid       = "VersionStateObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${var.tfstate_bucket_arn}/${var.tfstate_key_prefix}/*", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/environment/terraform.tfstate", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/generations/*/terraform.tfstate", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/generations/*/terraform.tfstate.tflock", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/environment/terraform.tfstate.tflock", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/desired/apply.tflock"]
  }

  # The backend deletes only its lockfile; a state object is never deleted by a deploy.
  statement {
    sid       = "VersionStateLockfile"
    effect    = "Allow"
    actions   = ["s3:DeleteObject"]
    resources = ["${var.tfstate_bucket_arn}/${var.tfstate_key_prefix}/*.tflock", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/generations/*/terraform.tfstate.tflock", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/environment/terraform.tfstate.tflock", "${var.tfstate_bucket_arn}/${dirname(var.tfstate_key_prefix)}/desired/apply.tflock"]
  }

  statement {
    sid       = "VersionStateList"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [var.tfstate_bucket_arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.tfstate_key_prefix}/*", "${dirname(var.tfstate_key_prefix)}/environment/*", "${dirname(var.tfstate_key_prefix)}/generations/*", "${dirname(var.tfstate_key_prefix)}/desired/*", ""]
    }
  }

  statement {
    sid       = "VersionStateKms"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.tfstate_kms_key_arn]
  }

}

data "aws_iam_policy_document" "artifacts" {
  source_policy_documents = var.fleet_enabled ? [data.aws_iam_policy_document.state[0].json] : []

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
    resources = ["${var.manifest_bucket_arn}/*"]
  }

  statement {
    sid       = "S3ListBuckets"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [var.manifest_bucket_arn]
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
      "kms:CreateGrant",
      "kms:GenerateDataKeyWithoutPlaintext",
      "kms:ReEncrypt*",
    ]
    resources = [var.kms_key_arn]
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
        local.instance_arn,
        local.volume_arn,
        local.eni_arn,
        local.sg_arn,
        local.subnet_arn,
        local.keypair_arn,
        local.image_arn,
      ],
      var.launch_template_arn != "" ? [var.launch_template_arn] : [],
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

  # The resolver gateway's Lambda function is created and updated imperatively by the deploy (Terraform owns only its
  # substrate), so the deploy role manages the function itself — scoped to that one name prefix.
  dynamic "statement" {
    for_each = var.resolver_gateway_execution_role_arn != "" ? [1] : []
    content {
      sid    = "ResolverGatewayFunction"
      effect = "Allow"
      actions = [
        "lambda:CreateFunction",
        "lambda:GetFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:UpdateFunctionCode",
        "lambda:UpdateFunctionConfiguration",
        "lambda:PutFunctionConcurrency",
        "lambda:AddPermission",
        "lambda:RemovePermission",
        "lambda:GetPolicy",
        "lambda:TagResource",
        "lambda:ListTags",
        # Versioned deploys, provisioned concurrency, and alias-qualified invocation. No lambda:DeleteFunction: unused
        # versions cost nothing, so the stage keeps them rather than pruning.
        "lambda:PublishVersion",
        "lambda:CreateAlias",
        "lambda:UpdateAlias",
        "lambda:GetAlias",
        "lambda:ListVersionsByFunction",
        "lambda:PutProvisionedConcurrencyConfig",
        "lambda:GetProvisionedConcurrencyConfig",
        "lambda:DeleteProvisionedConcurrencyConfig",
      ]
      resources = ["arn:aws:lambda:${var.region}:${var.account_id}:function:oxide-resolver-gateway-*"]
    }
  }

  dynamic "statement" {
    for_each = var.resolver_gateway_execution_role_arn != "" ? [1] : []
    content {
      sid       = "PassResolverGatewayRole"
      effect    = "Allow"
      actions   = ["iam:PassRole"]
      resources = concat([var.resolver_gateway_execution_role_arn], var.generation_gateway_execution_role_arns)
      condition {
        test     = "StringEquals"
        variable = "iam:PassedToService"
        values   = ["lambda.amazonaws.com"]
      }
    }
  }

  dynamic "statement" {
    for_each = var.l1_observer_execution_role_arn != "" ? [1] : []
    content {
      sid    = "L1ObserverFunction"
      effect = "Allow"
      actions = [
        "lambda:CreateFunction",
        "lambda:GetFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:UpdateFunctionCode",
        "lambda:UpdateFunctionConfiguration",
        "lambda:PutFunctionConcurrency",
        "lambda:AddPermission",
        "lambda:RemovePermission",
        "lambda:GetPolicy",
        "lambda:TagResource",
        "lambda:ListTags",
      ]
      resources = ["arn:aws:lambda:${var.region}:${var.account_id}:function:oxide-l1-observer-*"]
    }
  }

  dynamic "statement" {
    for_each = var.l1_observer_execution_role_arn != "" ? [1] : []
    content {
      sid       = "PassL1ObserverRole"
      effect    = "Allow"
      actions   = ["iam:PassRole"]
      resources = [var.l1_observer_execution_role_arn]
      condition {
        test     = "StringEquals"
        variable = "iam:PassedToService"
        values   = ["lambda.amazonaws.com"]
      }
    }
  }

  dynamic "statement" {
    for_each = var.l1_observer_execution_role_arn != "" ? [1] : []
    content {
      sid = "L1ObserverSchedule"
      actions = [
        "events:PutRule",
        "events:DeleteRule",
        "events:DescribeRule",
        "events:PutTargets",
        "events:RemoveTargets",
        "events:ListTargetsByRule",
        "events:TagResource",
      ]
      resources = ["arn:aws:events:${var.region}:${var.account_id}:rule/oxide-l1-observer-*"]
    }
  }
}

# ---------- Managed policy: fleet (ASG, ALB, ECS router, registrar Lambda, Cloud Map) ----------

# Everything the per-version fleet deploy creates and tears down. Writes are name-scoped to
# oxide-tee-* where the service supports it; the Describe/List families need "*" by AWS design.
# Customer-managed rather than inline: the three policy documents together exceed the role's
# 10,240-character aggregate inline-policy quota; a managed policy has its own 6,144-character quota.
data "aws_iam_policy_document" "fleet" {
  count = var.fleet_enabled ? 1 : 0

  statement {
    effect = "Allow"
    actions = [
      "autoscaling:CreateAutoScalingGroup",
      "autoscaling:UpdateAutoScalingGroup",
      "autoscaling:DeleteAutoScalingGroup",
      "autoscaling:SetDesiredCapacity",
      "autoscaling:PutLifecycleHook",
      "autoscaling:DeleteLifecycleHook",
      "autoscaling:CompleteLifecycleAction",
      "autoscaling:RecordLifecycleActionHeartbeat",
      "autoscaling:CreateOrUpdateTags",
      "autoscaling:DeleteTags",
      "autoscaling:EnableMetricsCollection",
      "autoscaling:StartInstanceRefresh",
    ]
    resources = [local.asg_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "cloudwatch:PutMetricAlarm",
      "cloudwatch:PutCompositeAlarm",
      "cloudwatch:DeleteAlarms",
      "cloudwatch:TagResource",
      "cloudwatch:UntagResource",
      "cloudwatch:ListTagsForResource",
    ]
    resources = [local.alarm_arn]
  }

  statement {
    effect    = "Allow"
    actions   = ["cloudwatch:DescribeAlarms"]
    resources = ["*"] # DescribeAlarms does not support resource-level scoping.
  }

  statement {
    effect = "Allow"
    actions = [
      "autoscaling:DescribeAutoScalingGroups",
      "autoscaling:DescribeAutoScalingInstances",
      "autoscaling:DescribeLifecycleHooks",
      "autoscaling:DescribeScalingActivities",
      "autoscaling:DescribeTrafficSources",
      "autoscaling:DescribeWarmPool",
      "autoscaling:DescribeInstanceRefreshes",
    ]
    resources = ["*"] # The autoscaling Describe* family does not support resource-level scoping.
  }


  statement {
    effect = "Allow"
    actions = [
      "elasticloadbalancing:CreateLoadBalancer",
      "elasticloadbalancing:DeleteLoadBalancer",
      "elasticloadbalancing:ModifyLoadBalancerAttributes",
      "elasticloadbalancing:CreateTargetGroup",
      "elasticloadbalancing:DeleteTargetGroup",
      "elasticloadbalancing:ModifyTargetGroup",
      "elasticloadbalancing:ModifyTargetGroupAttributes",
      "elasticloadbalancing:CreateListener",
      "elasticloadbalancing:DeleteListener",
      "elasticloadbalancing:ModifyListener",
      "elasticloadbalancing:AddTags",
      "elasticloadbalancing:DescribeLoadBalancers",
      "elasticloadbalancing:DescribeTargetGroups",
      "elasticloadbalancing:DescribeListeners",
      "elasticloadbalancing:DescribeTargetHealth",
      "elasticloadbalancing:DescribeLoadBalancerAttributes",
      "elasticloadbalancing:DescribeTargetGroupAttributes",
      "elasticloadbalancing:DescribeListenerAttributes",
      "elasticloadbalancing:DescribeListenerCertificates",
      "elasticloadbalancing:DescribeTags",
      "elasticloadbalancing:RemoveTags",
    ]
    resources = ["*"] # ELBv2 write ARNs embed generated ids; the oxide-tee-* names are enforced by the deploy.
  }

  statement {
    sid    = "AssociateFleetWaf"
    effect = "Allow"
    actions = [
      "wafv2:AssociateWebACL",
      "wafv2:DisassociateWebACL",
      "wafv2:GetWebACLForResource",
    ]
    resources = ["*"] # AssociateWebACL takes two resource ARNs (Web ACL + ALB); both carry generated ids the deploy names into place.
  }

  statement {
    effect = "Allow"
    actions = [
      "ecs:RegisterTaskDefinition",
      "ecs:DeregisterTaskDefinition",
      "ecs:DescribeTaskDefinition",
      "ecs:CreateService",
      "ecs:UpdateService",
      "ecs:DeleteService",
      "ecs:DescribeServices",
      "ecs:DescribeClusters",
      "ecs:ListTasks",
      "ecs:DescribeTasks",
      "ecs:TagResource",
      "ecs:UntagResource",
      "ecs:ListTagsForResource",
    ]
    resources = ["*"] # RegisterTaskDefinition and friends are non-resource-scopable.
  }

  statement {
    effect = "Allow"
    actions = [
      "lambda:CreateFunction",
      "lambda:DeleteFunction",
      "lambda:GetFunction",
      "lambda:GetFunctionConfiguration",
      "lambda:UpdateFunctionCode",
      "lambda:UpdateFunctionConfiguration",
      "lambda:AddPermission",
      "lambda:RemovePermission",
      "lambda:GetPolicy",
      "lambda:GetFunctionCodeSigningConfig",
      "lambda:GetFunctionRecursionConfig",
      "lambda:GetRuntimeManagementConfig",
      "lambda:ListVersionsByFunction",
      "lambda:ListTags",
      "lambda:TagResource",
      "lambda:UntagResource",
    ]
    resources = [local.lambda_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "events:PutRule",
      "events:DeleteRule",
      "events:DescribeRule",
      "events:PutTargets",
      "events:RemoveTargets",
      "events:ListTargetsByRule",
      "events:ListTagsForResource",
      "events:TagResource",
      "events:UntagResource",
    ]
    resources = [local.events_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "servicediscovery:CreateService",
      "servicediscovery:DeleteService",
      "servicediscovery:GetService",
      "servicediscovery:ListServices",
      "servicediscovery:GetNamespace",
      "servicediscovery:ListNamespaces",
      "servicediscovery:RegisterInstance",
      "servicediscovery:DeregisterInstance",
      "servicediscovery:UpdateInstanceCustomHealthStatus",
      "servicediscovery:GetInstance",
      "servicediscovery:ListInstances",
      "servicediscovery:DiscoverInstances",
      "servicediscovery:GetOperation",
      "servicediscovery:ListTagsForResource",
      "servicediscovery:TagResource",
      "servicediscovery:UntagResource",
    ]
    resources = ["*"] # Cloud Map ARNs embed generated ids; scoping is by the shared namespace.
  }

  # Cloud Map register/deregister (teardown drains instances) manages Route 53 health checks with
  # the caller's credentials, even for custom-health services in HTTP namespaces.
  statement {
    effect = "Allow"
    actions = [
      "route53:CreateHealthCheck",
      "route53:GetHealthCheck",
      "route53:UpdateHealthCheck",
      "route53:DeleteHealthCheck",
    ]
    resources = ["*"]
  }

  dynamic "statement" {
    for_each = var.fleet_route53_zone_arn == "" ? [] : [var.fleet_route53_zone_arn]
    iterator = fleet_zone

    content {
      sid    = "FleetDnsRecords"
      effect = "Allow"
      actions = [
        "route53:ChangeResourceRecordSets",
        "route53:ListResourceRecordSets",
        "route53:GetHostedZone",
      ]
      resources = [fleet_zone.value]
    }
  }

  dynamic "statement" {
    for_each = var.fleet_route53_zone_arn == "" ? [] : [1]

    content {
      sid       = "FleetDnsChangeStatus"
      effect    = "Allow"
      actions   = ["route53:GetChange"]
      resources = ["arn:aws:route53:::change/*"]
    }
  }

  statement {
    effect = "Allow"
    actions = [
      "ec2:CreateLaunchTemplate",
      "ec2:DeleteLaunchTemplate",
      "ec2:CreateLaunchTemplateVersion",
      "ec2:ModifyLaunchTemplate",
      "ec2:CreateTags",
      "ec2:DeleteTags",
    ]
    resources = [local.launch_tpl_arn]
  }

  statement {
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
    resources = ["${var.fleet_bucket_arn}/*"]
  }

  statement {
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [var.fleet_bucket_arn]
  }

  statement {
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [var.router_task_role_arn, var.router_execution_role_arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [var.registrar_role_arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com"]
    }
  }

  # First fleet deploy in a fresh account auto-creates the AWS-managed service-linked roles.
  statement {
    effect    = "Allow"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = [local.slr_arn]
    condition {
      test     = "StringEquals"
      variable = "iam:AWSServiceName"
      values   = ["ecs.amazonaws.com", "elasticloadbalancing.amazonaws.com", "autoscaling.amazonaws.com"]
    }
  }
}

resource "aws_iam_policy" "fleet" {
  count = var.fleet_enabled ? 1 : 0

  name        = "oxide-${var.name}-fleet"
  description = "Fleet deploy permissions for the oxide ${var.name} role (ASG, ALB, ECS router, registrar Lambda, Cloud Map)."
  policy      = data.aws_iam_policy_document.fleet[0].json
  tags        = var.tags

  lifecycle {
    precondition {
      condition     = length(jsonencode(jsondecode(data.aws_iam_policy_document.fleet[0].json))) <= 6144
      error_message = "The fleet managed policy exceeds the IAM limit of 6144 characters."
    }
    precondition {
      condition     = length(jsonencode(jsondecode(data.aws_iam_policy_document.artifacts.json))) + length(jsonencode(jsondecode(data.aws_iam_policy_document.compute.json))) <= 10240
      error_message = "The deployment role inline policies exceed the IAM aggregate limit of 10240 characters."
    }
  }
}

# Attached here, not through github-oidc's managed_policy_arns: that map keys on the ARN, which is
# unknown at plan time for a policy created in the same apply.
resource "aws_iam_role_policy_attachment" "fleet" {
  count = var.fleet_enabled ? 1 : 0

  role       = module.oidc.role_names[var.name]
  policy_arn = aws_iam_policy.fleet[0].arn
}

# ---------- Role + trust + inline policies, via the shared github-oidc module ----------

# The role name (oxide-<name>), the GitHub-OIDC trust (scoped subjects, wildcard-
# tail rejection), and the two inline policies above are all minted by github-oidc.
# This module supplies the boundary (passed as permissions_boundary) and the inline
# policy documents; the fleet managed policy attaches to the role above.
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
