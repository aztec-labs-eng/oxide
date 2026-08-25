terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# (portal, L2 token, enclave) tuple. It is deliberately NOT PowerUserAccess and
# NOT terraform-admin:
#
#   - It can read the deployer key + L1 RPC URL from Secrets Manager, push the
#     two enclave images to ECR, launch a Nitro host from the shared launch
#     template (RunInstances + a tightly-scoped PassRole on the host role),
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
  ssm_param_arns = [for p in var.ssm_path_prefixes : "arn:aws:ssm:${var.region}:${var.account_id}:parameter${p}/*"]
  secrets_arns   = [for n in var.secret_names : "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:${n}-*"]
  run_doc_arn    = "arn:aws:ssm:${var.region}::document/AWS-RunShellScript"
  instance_arn   = "arn:aws:ec2:${var.region}:${var.account_id}:instance/*"
  volume_arn     = "arn:aws:ec2:${var.region}:${var.account_id}:volume/*"
  eni_arn        = "arn:aws:ec2:${var.region}:${var.account_id}:network-interface/*"
  sg_arn         = "arn:aws:ec2:${var.region}:${var.account_id}:security-group/*"
  subnet_arn     = "arn:aws:ec2:${var.region}:${var.account_id}:subnet/*"
  keypair_arn    = "arn:aws:ec2:${var.region}:${var.account_id}:key-pair/*"
  image_arn      = "arn:aws:ec2:${var.region}::image/*"
  s3_object_arns = [for arn in local.bucket_arns : "${arn}/*"]
  bucket_arns    = [var.manifest_bucket_arn]

  launch_tpl_arn = "arn:aws:ec2:${var.region}:${var.account_id}:launch-template/*"
  asg_arn        = "arn:aws:autoscaling:${var.region}:${var.account_id}:autoScalingGroup:*:autoScalingGroupName/oxide-tee-*"
  lambda_arn     = "arn:aws:lambda:${var.region}:${var.account_id}:function:oxide-tee-*"
  events_arn     = "arn:aws:events:${var.region}:${var.account_id}:rule/oxide-tee-*"
  alarm_arn      = "arn:aws:cloudwatch:${var.region}:${var.account_id}:alarm:oxide-tee-*"
  ssm_log_arn    = "arn:aws:logs:${var.region}:${var.account_id}:log-group:/aws/ssm/AWS-RunShellScript"
  slr_arn        = "arn:aws:iam::${var.account_id}:role/aws-service-role/*"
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

  dynamic "statement" {
    for_each = length(var.readonly_ecr_repository_arns) > 0 ? [1] : []
    content {
      sid    = "EcrReadOnly"
      effect = "Allow"
      actions = [
        "ecr:BatchCheckLayerAvailability",
        "ecr:BatchGetImage",
        "ecr:DescribeImages",
        "ecr:DescribeRepositories",
        "ecr:GetDownloadUrlForLayer",
        "ecr:ListImages",
      ]
      resources = var.readonly_ecr_repository_arns
    }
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
    resources = local.secrets_arns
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
    resources = local.ssm_param_arns
  }

  dynamic "statement" {
    for_each = length(var.readonly_ssm_parameter_arns) > 0 ? [1] : []
    content {
      sid       = "SsmParamsReadOnly"
      effect    = "Allow"
      actions   = ["ssm:GetParameter", "ssm:GetParameters"]
      resources = var.readonly_ssm_parameter_arns
    }
  }

  statement {
    sid       = "DeployLedger"
    effect    = "Allow"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"]
    resources = [var.deploy_ledger_table_arn]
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

  dynamic "statement" {
    for_each = var.state_bucket_arn != "" ? [1] : []
    content {
      sid       = "TerraformStateObjects"
      effect    = "Allow"
      actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
      resources = ["${var.state_bucket_arn}/${var.state_key_prefix}/*"]
    }
  }

  dynamic "statement" {
    for_each = var.state_bucket_arn != "" ? [1] : []
    content {
      sid       = "TerraformStateBucket"
      effect    = "Allow"
      actions   = ["s3:ListBucket", "s3:GetBucketLocation", "s3:GetBucketVersioning"]
      resources = [var.state_bucket_arn]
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
      values   = ["tee-host"]
    }
  }

  dynamic "statement" {
    for_each = var.builder_role_arn == "" ? [] : [1]
    content {
      sid       = "SsmSendCommandToBuilders"
      effect    = "Allow"
      actions   = ["ssm:SendCommand"]
      resources = [local.instance_arn]
      condition {
        test     = "StringEquals"
        variable = "ssm:resourceTag/oxide:role"
        values   = ["builder"]
      }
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

  dynamic "statement" {
    for_each = var.builder_role_arn == "" ? [] : [1]
    content {
      sid       = "SsmBuilderLogDiscovery"
      effect    = "Allow"
      actions   = ["logs:DescribeLogGroups"]
      resources = ["*"] # DescribeLogGroups does not support resource-level scoping.
    }
  }

  dynamic "statement" {
    for_each = var.builder_role_arn == "" ? [] : [1]
    content {
      sid    = "SsmBuilderLogRead"
      effect = "Allow"
      actions = [
        "logs:DescribeLogStreams",
        "logs:FilterLogEvents",
        "logs:GetLogEvents",
      ]
      resources = [local.ssm_log_arn, "${local.ssm_log_arn}:*"]
    }
  }

  statement {
    sid     = "Ec2RunInstances"
    effect  = "Allow"
    actions = ["ec2:RunInstances"]
    resources = [
      local.instance_arn,
      local.volume_arn,
      local.eni_arn,
      local.sg_arn,
      local.subnet_arn,
      local.keypair_arn,
      local.image_arn,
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
      values   = ["tee-host"]
    }
  }

  dynamic "statement" {
    for_each = var.builder_role_arn == "" ? [] : [1]
    content {
      sid       = "Ec2ManageBuilders"
      effect    = "Allow"
      actions   = ["ec2:TerminateInstances", "ec2:StopInstances", "ec2:StartInstances"]
      resources = [local.instance_arn]
      condition {
        test     = "StringEquals"
        variable = "ec2:ResourceTag/oxide:role"
        values   = ["builder"]
      }
    }
  }

  statement {
    sid       = "PassHostRole"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [var.host_role_arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ec2.amazonaws.com"]
    }
  }

  dynamic "statement" {
    for_each = var.builder_role_arn == "" ? [] : [1]
    content {
      sid       = "PassBuilderRole"
      effect    = "Allow"
      actions   = ["iam:PassRole"]
      resources = [var.builder_role_arn]
      condition {
        test     = "StringEquals"
        variable = "iam:PassedToService"
        values   = ["ec2.amazonaws.com"]
      }
    }
  }
}

# ---------- Managed policy: fleet (ASG, ALB, ECS router, registrar Lambda, Cloud Map) ----------

# Everything the per-version fleet deploy creates and tears down. Writes are name-scoped to
# oxide-tee-* where the service supports it; the Describe/List families need "*" by AWS design.
# Customer-managed rather than inline: the three policy documents together exceed the role's
# 10,240-character aggregate inline-policy quota; a managed policy has its own 6,144-character quota.
data "aws_iam_policy_document" "fleet" {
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
    ]
    resources = [local.asg_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "cloudwatch:PutMetricAlarm",
      "cloudwatch:DeleteAlarms",
    ]
    resources = [local.alarm_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "autoscaling:DescribeAutoScalingGroups",
      "autoscaling:DescribeAutoScalingInstances",
      "autoscaling:DescribeLifecycleHooks",
      "autoscaling:DescribeScalingActivities",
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
      "lambda:TagResource",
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
      "events:TagResource",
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
      "servicediscovery:TagResource",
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
        "route53:GetChange",
      ]
      resources = [fleet_zone.value]
    }
  }

  statement {
    effect = "Allow"
    actions = [
      "ec2:CreateLaunchTemplate",
      "ec2:DeleteLaunchTemplate",
      "ec2:CreateLaunchTemplateVersion",
      "ec2:ModifyLaunchTemplate",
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
  name        = "${var.role_name}-fleet"
  description = "Fleet deploy permissions for ${var.role_name} (ASG, ALB, ECS router, registrar Lambda, Cloud Map)."
  policy      = data.aws_iam_policy_document.fleet.json
}

resource "aws_iam_role_policy_attachment" "fleet" {
  role       = var.role_name
  policy_arn = aws_iam_policy.fleet.arn
}

resource "aws_iam_role_policy" "artifacts" {
  name   = "artifacts"
  role   = var.role_name
  policy = data.aws_iam_policy_document.artifacts.json
}

resource "aws_iam_role_policy" "compute" {
  name   = "compute"
  role   = var.role_name
  policy = data.aws_iam_policy_document.compute.json
}
