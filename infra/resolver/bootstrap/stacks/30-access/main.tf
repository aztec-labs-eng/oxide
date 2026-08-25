
locals {
  role_name                    = "oxide-resolver-deploy-${var.env_name}"
  ssm_prefix                   = "/oxide/${var.env_name}/resolver"
  secrets_prefix               = "oxide/${var.env_name}/resolver"
  state_bucket                 = "oxide-infra-tfstate-${local.account_id}"
  protocol_manifest_policy_arn = "arn:aws:iam::${local.account_id}:policy/oxide-resolver-manifest-publisher-${var.env_name}"

  ecr_repositories = ["oxide-account-service-${var.env_name}", "oxide-resolver-service-${var.env_name}"]

  protocol_version_reads = [
    "pool",
    "aztec-node-url",
    "rollup-version",
    "fee-juice-bridge-amount",
    "portal",
    "l2-token",
    "enclave-url",
  ]

  resolver_version_writes = [
    "l2-resolver-account",
    "l2-resolver-account-secret",
    "resolver-fee-juice-pending-claim",
  ]

  protocol_secret_reads = [
    "l1-rpc-url",
    "portal-deployer-key",
    "etherscan-api-key",
  ]
}

data "aws_iam_role" "deploy" { name = local.role_name }
data "aws_kms_alias" "resolver" { name = "alias/oxide-resolver-${var.env_name}" }

data "aws_ssm_parameter" "registration_ui_bucket" { name = "${local.ssm_prefix}/registration-ui-bucket" }
data "aws_ssm_parameter" "registration_ui_cf" { name = "${local.ssm_prefix}/registration-ui-cloudfront-id" }
data "aws_ssm_parameter" "gateway_execution_role" { name = "${local.ssm_prefix}/gateway/execution-role-arn" }
data "aws_ssm_parameter" "svc_host_launch_template" { name = "${local.ssm_prefix}/svc-host/launch-template-id" }
data "aws_ssm_parameter" "svc_host_role" { name = "${local.ssm_prefix}/svc-host/role-arn" }

locals {
  registration_ui_bucket_arn = "arn:aws:s3:::${data.aws_ssm_parameter.registration_ui_bucket.value}"
}


data "aws_iam_policy_document" "artifacts" {
  statement {
    sid       = "EcrAuth"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"] # AWS requires "*" for the token endpoint.
  }

  statement {
    sid    = "EcrAppRepositories"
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
    resources = [
      for name in local.ecr_repositories :
      "arn:aws:ecr:${local.region}:${local.account_id}:repository/${name}"
    ]
  }

  statement {
    sid       = "AppCmk"
    effect    = "Allow"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:DescribeKey", "kms:CreateGrant"]
    resources = [data.aws_kms_alias.resolver.target_key_arn]
  }

  statement {
    sid       = "RegistrationUiObjects"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
    resources = ["${local.registration_ui_bucket_arn}/*"]
  }

  statement {
    sid       = "RegistrationUiBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [local.registration_ui_bucket_arn]
  }

  statement {
    sid       = "RegistrationUiCloudFrontInvalidate"
    effect    = "Allow"
    actions   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
    resources = ["arn:aws:cloudfront::${local.account_id}:distribution/${data.aws_ssm_parameter.registration_ui_cf.value}"]
  }

  statement {
    sid       = "DeployLedger"
    effect    = "Allow"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"]
    resources = ["arn:aws:dynamodb:${local.region}:${local.account_id}:table/oxide-deploy-ledger-${var.env_name}"]
  }

  statement {
    sid       = "TerraformStateObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["arn:aws:s3:::${local.state_bucket}/oxide-resolver/${var.env_name}/*"]
  }

  statement {
    sid       = "TerraformStateBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation", "s3:GetBucketVersioning"]
    resources = ["arn:aws:s3:::${local.state_bucket}"]
  }
}


data "aws_iam_policy_document" "compute" {
  statement {
    sid    = "ResolverGatewayFunction"
    effect = "Allow"
    actions = [
      "lambda:CreateFunction",
      "lambda:DeleteFunction",
      "lambda:GetFunction",
      "lambda:GetFunctionCodeSigningConfig",
      "lambda:GetFunctionConfiguration",
      "lambda:ListVersionsByFunction",
      "lambda:UpdateFunctionCode",
      "lambda:UpdateFunctionConfiguration",
      "lambda:PutFunctionConcurrency",
      "lambda:DeleteFunctionConcurrency",
      "lambda:AddPermission",
      "lambda:RemovePermission",
      "lambda:GetPolicy",
      "lambda:TagResource",
      "lambda:UntagResource",
      "lambda:ListTags",
    ]
    resources = ["arn:aws:lambda:${local.region}:${local.account_id}:function:oxide-resolver-gateway-*"]
  }

  statement {
    sid       = "PassResolverGatewayRole"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [data.aws_ssm_parameter.gateway_execution_role.value]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com"]
    }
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
      "arn:aws:ec2:${local.region}:${local.account_id}:key-pair/*",
      "arn:aws:ec2:${local.region}::image/*",
      "arn:aws:ec2:${local.region}:${local.account_id}:launch-template/${data.aws_ssm_parameter.svc_host_launch_template.value}",
    ]
  }

  statement {
    sid    = "Ec2Describe"
    effect = "Allow"
    actions = [
      "ec2:DescribeAddresses",
      "ec2:DescribeIamInstanceProfileAssociations",
      "ec2:DescribeImages",
      "ec2:DescribeInstanceAttribute",
      "ec2:DescribeInstanceCreditSpecifications",
      "ec2:DescribeInstanceStatus",
      "ec2:DescribeInstanceTypes",
      "ec2:DescribeInstances",
      "ec2:DescribeKeyPairs",
      "ec2:DescribeLaunchTemplateVersions",
      "ec2:DescribeLaunchTemplates",
      "ec2:DescribeNetworkInterfaces",
      "ec2:DescribeSecurityGroups",
      "ec2:DescribeSubnets",
      "ec2:DescribeTags",
      "ec2:DescribeVolumes",
      "ec2:DescribeVpcs",
    ]
    resources = ["*"] # EC2 Describe* APIs do not support resource-level scoping.
  }

  # Lambda releases VPC ENIs asynchronously after the gateway function is destroyed. The resolver
  # teardown waits for Lambda to detach them, then removes only detached ENIs whose description names
  # that gateway function so the resolver bootstrap security group can be deleted deterministically.
  statement {
    sid       = "Ec2DeleteResolverGatewayEnis"
    effect    = "Allow"
    actions   = ["ec2:DeleteNetworkInterface"]
    resources = ["arn:aws:ec2:${local.region}:${local.account_id}:network-interface/*"]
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
    sid       = "Ec2ManageServiceHosts"
    effect    = "Allow"
    actions   = ["ec2:TerminateInstances", "ec2:StopInstances", "ec2:StartInstances"]
    resources = ["arn:aws:ec2:${local.region}:${local.account_id}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/oxide:tier"
      values   = ["svc-host"]
    }
  }

  statement {
    sid       = "Ec2ElasticIps"
    effect    = "Allow"
    actions   = ["ec2:AssociateAddress", "ec2:DisassociateAddress", "ec2:DescribeAddresses"]
    resources = ["*"] # EIP APIs are largely non-resource-scopable; the boundary keeps this in ec2.
  }

  statement {
    sid       = "PassServiceHostRole"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [data.aws_ssm_parameter.svc_host_role.value]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ec2.amazonaws.com"]
    }
  }

  statement {
    sid       = "SsmSendCommandDocument"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:aws:ssm:${local.region}::document/AWS-RunShellScript"]
  }

  statement {
    sid       = "SsmSendCommandToServiceHosts"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:aws:ec2:${local.region}:${local.account_id}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/oxide:tier"
      values   = ["svc-host"]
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
}


data "aws_iam_policy_document" "state" {
  statement {
    sid    = "AppParameters"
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
    resources = ["arn:aws:ssm:${local.region}:${local.account_id}:parameter${local.ssm_prefix}/*"]
  }

  statement {
    sid     = "ProtocolInputParameters"
    effect  = "Allow"
    actions = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
    resources = concat(
      [
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/l1/*",
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/shared/env-manifest-bucket",
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/shared/env-manifest-cloudfront-id",
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/shared/env-manifest-url",
      ],
      [
        for key in local.protocol_version_reads :
        "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/versions/*/${key}"
      ],
    )
  }

  statement {
    sid     = "ResolverVersionParameters"
    effect  = "Allow"
    actions = ["ssm:GetParameter", "ssm:GetParameters", "ssm:PutParameter", "ssm:DeleteParameter"]
    resources = [
      for key in local.resolver_version_writes :
      "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/versions/*/${key}"
    ]
  }

  statement {
    sid       = "AppSecrets"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = ["arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:${local.secrets_prefix}/*"]
  }

  statement {
    sid     = "ProtocolInputSecrets"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [
      for name in local.protocol_secret_reads :
      "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:oxide/${var.env_name}/${name}-*"
    ]
  }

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

resource "aws_iam_role_policy" "artifacts" {
  name   = "artifacts"
  role   = data.aws_iam_role.deploy.name
  policy = data.aws_iam_policy_document.artifacts.json
}

resource "aws_iam_role_policy" "compute" {
  name   = "compute"
  role   = data.aws_iam_role.deploy.name
  policy = data.aws_iam_policy_document.compute.json
}

resource "aws_iam_role_policy" "state" {
  name   = "state"
  role   = data.aws_iam_role.deploy.name
  policy = data.aws_iam_policy_document.state.json
}

resource "aws_iam_role_policy_attachment" "protocol_manifest_publisher" {
  role       = data.aws_iam_role.deploy.name
  policy_arn = local.protocol_manifest_policy_arn
}
