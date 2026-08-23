# The resolver's access wave. `00-core` created `oxide-resolver-deploy`, its boundary and its OIDC trust
# before anything it can be granted on existed; this root attaches the policies, once every producer
# state is up.
#
# Written inline rather than through `modules/deploy-role`: that module is the protocol's role, built
# around a TEE fleet this layer does not have, and the resolver's surface is a different one — one
# Lambda, one host, two sites, two stores. The relayer's flat root writes its grants the same way.
#
# The whole point of the split is that this list is short and readable. Everything under
# `/oxide/<env>/resolver/*` and `oxide/<env>/resolver/*` is the resolver's own and is granted by prefix;
# everything else is the seam, and every row of it is named.

locals {
  role_name      = "oxide-resolver-deploy"
  ssm_prefix     = "/oxide/${var.env_name}/resolver"
  secrets_prefix = "oxide/${var.env_name}/resolver"
  state_bucket   = "oxide-infra-tfstate-${local.account_id}"

  # The two images this layer builds and pushes. The four tee repositories are the protocol's and
  # `oxide-relayer` is the relayer tree's.
  ecr_repositories = ["oxide-account-service", "oxide-resolver-service"]

  # What the resolver reads out of the protocol's version space. Named one by one, like the
  # relayer's: `/oxide/<env>/versions/*` also holds the operator account's key material and the
  # protocol's own outputs, and the resolver has no business with either.
  protocol_version_reads = [
    "pool",
    "aztec-node-url",
    "rollup-version",
    "fee-juice-bridge-amount",
    "portal",
    "l2-token",
    "enclave-url",
  ]

  # The resolver's own per-version state, which happens to live in the protocol's version space
  # because it is scoped to a version: the L2 account the watcher broadcasts SIPA notes from, its
  # re-derivation material, and the crash-safe fee-juice claim beside it. The resolver writes these.
  resolver_version_writes = [
    "l2-resolver-account",
    "l2-resolver-account-secret",
    "resolver-fee-juice-pending-claim",
  ]

  # Protocol secrets the resolver reads. `prover-node-url` is absent because it is not one: only the
  # relayer reads it, so it is declared and granted in the relayer's own tree.
  protocol_secret_reads = [
    "l1-rpc-url",
    "portal-deployer-key",
    "etherscan-api-key",
  ]
}

data "aws_iam_role" "deploy" { name = local.role_name }
data "aws_kms_alias" "resolver" { name = "alias/oxide-resolver-${var.env_name}" }

# The protocol's CMK. The resolver never encrypts under it except in one place — the env manifest is
# oxide's document and its bucket is SSE-KMS on this key — so the grant below is scoped to S3.
data "aws_kms_alias" "protocol" { name = "alias/oxide-${var.env_name}" }

data "aws_ssm_parameter" "registration_ui_bucket" { name = "${local.ssm_prefix}/registration-ui-bucket" }
data "aws_ssm_parameter" "registration_ui_cf" { name = "${local.ssm_prefix}/registration-ui-cloudfront-id" }
data "aws_ssm_parameter" "gateway_execution_role" { name = "${local.ssm_prefix}/gateway/execution-role-arn" }
data "aws_ssm_parameter" "svc_host_launch_template" { name = "${local.ssm_prefix}/svc-host/launch-template-id" }
data "aws_ssm_parameter" "svc_host_role" { name = "${local.ssm_prefix}/svc-host/role-arn" }
data "aws_ssm_parameter" "env_manifest_bucket" { name = "/oxide/${var.env_name}/shared/env-manifest-bucket" }
data "aws_ssm_parameter" "env_manifest_cf" { name = "/oxide/${var.env_name}/shared/env-manifest-cloudfront-id" }

locals {
  registration_ui_bucket_arn = "arn:aws:s3:::${data.aws_ssm_parameter.registration_ui_bucket.value}"
  env_manifest_bucket_arn    = "arn:aws:s3:::${data.aws_ssm_parameter.env_manifest_bucket.value}"
}

# ---------- Artifacts: the images, the sites, the manifest, and this layer's state ----------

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

  # One object, not the bucket: the resolver patches its two endpoints into oxide's document. The
  # bucket's own policy is deliberately not the grant point — see this tree's README.
  statement {
    sid       = "EnvManifestObject"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${local.env_manifest_bucket_arn}/${var.env_name}.json"]
  }

  statement {
    sid       = "EnvManifestBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [local.env_manifest_bucket_arn]
  }

  # The manifest bucket encrypts under the protocol's CMK, so writing an object needs a data key from
  # it. Scoped by ViaService: this is an S3 grant that happens to name a KMS key, not KMS access.
  statement {
    sid       = "ProtocolCmkForManifestWrites"
    effect    = "Allow"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [data.aws_kms_alias.protocol.target_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${local.region}.amazonaws.com"]
    }
  }

  statement {
    sid     = "CloudFrontInvalidate"
    effect  = "Allow"
    actions = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
    resources = [
      "arn:aws:cloudfront::${local.account_id}:distribution/${data.aws_ssm_parameter.registration_ui_cf.value}",
      "arn:aws:cloudfront::${local.account_id}:distribution/${data.aws_ssm_parameter.env_manifest_cf.value}",
    ]
  }

  # The deploy applies `infra/resolver/services`, whose state sits under this layer's own prefix in the
  # account's shared state bucket. Locking is the S3 lock object beside the state (`use_lockfile`),
  # which is why the boundary needs no dynamodb.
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

# ---------- Compute: the gateway function, the service host, and staging onto it ----------

data "aws_iam_policy_document" "compute" {
  # `20-edge` owns the gateway's substrate — the execution role, the HTTP API, the security group;
  # `infra/resolver/services` owns the function, because the function needs an image and an image is a
  # deploy-time fact. Scoped to that one name prefix.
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

  # Terraform reads an `aws_instance` back through more of this family than a RunInstances call
  # needs, so the list covers a refresh as well as a create. None of it is resource-scopable.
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

  # account-service is published at a stable address, so the deploy moves the EIP onto whichever
  # instance is current.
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

# ---------- State: this layer's own space, plus the seam ----------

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
        # The shared L1 facts. This layer's own key handles are under its own prefix, granted above —
        # it reads nothing out of oxide's key space.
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

  # The resolver's L2 account material and its fee-juice claim are SecureStrings written with no
  # KeyId, like every other SecureString in this repo, so they decrypt under the account's
  # AWS-managed SSM key. Scoped by ViaService: this grants SSM, not KMS at large.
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
