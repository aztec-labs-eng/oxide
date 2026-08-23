locals {
  kms_alias       = "alias/oxide-${var.env_name}"
  secrets_prefix  = "oxide/${var.env_name}"
  deploy_role_arn = "arn:aws:iam::${local.account_id}:role/oxide-deploy"

  # The protocol's images. The resolver's three are built and stored by its own core stack.
  repositories = {
    oxide-tee           = "Nitro EIF wrapper image. PCR0 appears in the tag suffix."
    oxide-tee-proxy     = "HTTP-to-VSOCK proxy bundle image."
    oxide-tee-router    = "TEE fleet identity router image."
    oxide-tee-registrar = "TEE fleet registrar Lambda image."
  }
}

data "aws_kms_alias" "oxide" { name = local.kms_alias }

module "ecr" {
  source = "../../../../modules/oxide-ecr"
  repositories = {
    for name, description in local.repositories : name => { description = description }
  }
  kms_key_arn  = data.aws_kms_alias.oxide.target_key_arn
  force_delete = var.ephemeral
}

module "env_manifest_bucket" {
  source               = "../../../../modules/static-site"
  env_name             = var.env_name
  purpose              = "env-manifest"
  bucket_name          = "oxide-env-manifest-${var.env_name}-${local.account_id}"
  kms_key_arn          = data.aws_kms_alias.oxide.target_key_arn
  writer_role_arn      = local.deploy_role_arn
  spa_fallback         = false
  default_root_object  = ""
  allow_writer_delete  = false
  cors                 = true
  force_destroy_bucket = var.ephemeral
}

# The protocol owns the manifest resources, so it also publishes the exact cross-layer capability for
# updating them. The resolver attaches this policy to its deploy role in its own 30-access state; neither
# state has to own or discover the other's resources. In the parallel environment bootstrap this policy is
# deliberately a timing dependency rather than a graph edge: protocol reaches this stack before resolver's
# slow edge + data waves reach 30-access today. The attachment fails closed if that assumption ever changes.
data "aws_iam_policy_document" "resolver_manifest_publisher" {
  statement {
    sid       = "EnvManifestObject"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${module.env_manifest_bucket.bucket_arn}/${var.env_name}.json"]
  }

  statement {
    sid       = "EnvManifestBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [module.env_manifest_bucket.bucket_arn]
  }

  statement {
    sid       = "ProtocolCmkForManifestWrites"
    effect    = "Allow"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [data.aws_kms_alias.oxide.target_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${local.region}.amazonaws.com"]
    }
  }

  statement {
    sid       = "EnvManifestCloudFrontInvalidate"
    effect    = "Allow"
    actions   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
    resources = [module.env_manifest_bucket.cloudfront_distribution_arn]
  }
}

resource "aws_iam_policy" "resolver_manifest_publisher" {
  name        = "oxide-resolver-manifest-publisher-${var.env_name}"
  description = "Resolver deploy permission to update the ${var.env_name} protocol manifest."
  policy      = data.aws_iam_policy_document.resolver_manifest_publisher.json
}

# The protocol's secrets, and only those. The resolver's are in its tree and the relayer's in its own,
# because each layer's deploy role is granted on its own secret prefix and nothing else.
module "secrets" {
  for_each = {
    portal-deployer-key = "L1 deployer EOA private key. Populated out of band."
    l1-rpc-url          = "Single-node L1 JSON-RPC endpoint. Populated out of band."
    etherscan-api-key   = "Etherscan V2 API key. Populated out of band."
  }
  source                  = "../../../../modules/secrets"
  name                    = "${local.secrets_prefix}/${each.key}"
  description             = each.value
  kms_key_arn             = data.aws_kms_alias.oxide.target_key_arn
  allowed_reader_arns     = [local.deploy_role_arn]
  recovery_window_in_days = var.ephemeral ? 0 : 30
}

# An account-wide COST budget, not a resolver one. It measures whatever runs in this account, so it
# belongs to the account rather than to any workload in it.
resource "aws_sns_topic" "budget" {
  name = "oxide-budget-${var.env_name}"
}

resource "aws_sns_topic_subscription" "budget_email" {
  count     = var.budget_alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.budget.arn
  protocol  = "email"
  endpoint  = var.budget_alert_email
}

data "aws_iam_policy_document" "budget_topic" {
  statement {
    sid       = "AllowBudgetsAndAlarmsPublish"
    effect    = "Allow"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.budget.arn]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com", "cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "budget" {
  arn    = aws_sns_topic.budget.arn
  policy = data.aws_iam_policy_document.budget_topic.json
}

resource "aws_budgets_budget" "account" {
  name         = "oxide-${var.env_name}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_limit_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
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
  depends_on = [aws_sns_topic_policy.budget]
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = merge(
    {
      for name, repository in module.ecr.repository_urls : "shared/ecr/${name}-uri" => {
        description = "ECR repository URI for ${name}."
        value       = repository
      }
    },
    {
      "shared/env-manifest-bucket"        = { description = "Env manifest bucket.", value = module.env_manifest_bucket.bucket_id }
      "shared/env-manifest-cloudfront-id" = { description = "Env manifest distribution.", value = module.env_manifest_bucket.cloudfront_distribution_id }
      "shared/env-manifest-url"           = { description = "Env manifest URL.", value = "${trimsuffix(module.env_manifest_bucket.site_url, "/")}/${var.env_name}.json" }
      "shared/budget-topic-arn"           = { description = "Account budget topic.", value = aws_sns_topic.budget.arn }
    }
  )
}

output "cloudfront_distribution_ids" {
  value = [module.env_manifest_bucket.cloudfront_distribution_id]
}
