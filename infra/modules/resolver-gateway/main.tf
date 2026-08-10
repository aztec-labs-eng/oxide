terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Substrate for the elastic resolver gateway: the Lambda execution role, the fleet's security group, its log group +
# rate-limiter-outage alarm, and the HTTP API fronting it.
#
# The Lambda function itself is NOT created here. Terraform provisions substrate only, and the function needs an image
# that does not exist at bootstrap time — the deploy stage script creates and updates it imperatively.

locals {
  function_name = "oxide-${var.name}"
  function_arn  = "arn:aws:lambda:${var.region}:${var.account_id}:function:${local.function_name}"
  log_group     = "/aws/lambda/${local.function_name}"
}

# ---------- Execution role ----------

data "aws_iam_policy_document" "trust" {
  statement {
    sid     = "LambdaAssumesThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "execution" {
  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${var.region}:${var.account_id}:log-group:${local.log_group}:*"]
  }

  # VPC-attached functions manage their own ENIs; these actions have no resource-level scoping by AWS design.
  statement {
    sid    = "VpcEnis"
    effect = "Allow"
    actions = [
      "ec2:CreateNetworkInterface",
      "ec2:DescribeNetworkInterfaces",
      "ec2:DeleteNetworkInterface",
      "ec2:AssignPrivateIpAddresses",
      "ec2:UnassignPrivateIpAddresses",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "ReadRuntimeSecrets"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = var.runtime_secret_arns
  }

  statement {
    sid       = "DecryptRuntimeSecrets"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [var.kms_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
  }

  # Lambda decrypts the function's environment as this role at init, under whichever key encrypts it — the
  # AWS-managed `aws/lambda` one unless a CMK is configured. Without this the runtime never starts, and it
  # fails before it can log anything.
  statement {
    sid       = "DecryptEnvironment"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["lambda.${var.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = local.function_name
  description        = "Execution role for the oxide resolver gateway (${var.name})."
  assume_role_policy = data.aws_iam_policy_document.trust.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "execution" {
  name   = "gateway"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution.json
}

# ---------- Security group ----------
#
# Egress-only: the fleet reaches the store, the cache, Secrets Manager, and the L1 RPC. Nothing dials in — invocations
# arrive through the Lambda control plane, not over the network.

resource "aws_security_group" "this" {
  name        = local.function_name
  description = "oxide-${var.name}: resolver gateway fleet, egress-only."
  vpc_id      = var.vpc_id
  tags = merge(var.tags, {
    Name = local.function_name
  })
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  description       = "Egress to the resolver store, the rate-limiter cache, Secrets Manager, and the L1 RPC."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# ---------- Logs + rate-limiter outage alarm ----------
#
# Pre-created so the retention policy is owned here rather than defaulting to never-expire on first invoke.

resource "aws_cloudwatch_log_group" "this" {
  # checkov:skip=CKV_AWS_158:Gateway logs carry no key material or user data (name hashes and SIPA addresses are public on-chain), so the default AWS-managed key is sufficient.
  name              = local.log_group
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

# Fail-closed means a cache blip and a persistent misconfiguration (bad AUTH token, wrong endpoint) look identical from
# the outside: every resolve 503s. This makes both visible.
resource "aws_cloudwatch_log_metric_filter" "rate_limiter_unavailable" {
  name           = "${local.function_name}-rate-limiter-unavailable"
  log_group_name = aws_cloudwatch_log_group.this.name
  pattern        = "\"rate limiter unavailable\""

  metric_transformation {
    name      = "RateLimiterUnavailable"
    namespace = "Oxide/ResolverGateway"
    value     = "1"
    unit      = "Count"
    # Absent data must read as zero, otherwise the alarm sits in INSUFFICIENT_DATA whenever the gateway is healthy.
    default_value = 0
  }
}

resource "aws_cloudwatch_metric_alarm" "rate_limiter_unavailable" {
  alarm_name        = "${local.function_name}-rate-limiter-unavailable"
  alarm_description = "The resolver gateway is refusing resolves because the rate-limiter store is unreachable (cache maintenance, or a persistent misconfiguration such as a stale AUTH token)."

  namespace           = aws_cloudwatch_log_metric_filter.rate_limiter_unavailable.metric_transformation[0].namespace
  metric_name         = aws_cloudwatch_log_metric_filter.rate_limiter_unavailable.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.rate_limiter_alarm_threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# ---------- HTTP API ----------
#
# HTTP API rather than a REST API: cheaper, and its 30s integration timeout is enough for a warm resolve. The CORS
# config lives here because browser wallets (MetaMask's CCIP-Read fetch) call the gateway cross-origin and the app
# itself sends no CORS headers.

resource "aws_apigatewayv2_api" "this" {
  name          = local.function_name
  description   = "oxide ${var.name}: ENS CCIP gateway."
  protocol_type = "HTTP"

  cors_configuration {
    allow_origins = ["*"]
    allow_methods = ["GET", "POST", "OPTIONS", "HEAD"]
    allow_headers = ["*"]
  }

  tags = var.tags
}

# The function ARN is constructed rather than referenced: API Gateway does not validate that the target exists, which
# is what lets the substrate exist before the first image is ever built.
resource "aws_apigatewayv2_integration" "this" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = local.function_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = var.integration_timeout_ms
}

# Explicit routes only: a junk path 404s free at the edge instead of paying for an invoke.
resource "aws_apigatewayv2_route" "routes" {
  for_each  = toset(["GET /{sender}/{data}", "POST /", "GET /health"])
  api_id    = aws_apigatewayv2_api.this.id
  route_key = each.value
  target    = "integrations/${aws_apigatewayv2_integration.this.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  # checkov:skip=CKV_AWS_401:Access logging needs a dedicated log-group + retention budget; deferred with the rest of this bootstrap's logging posture. The function's own log group is retained.
  api_id      = aws_apigatewayv2_api.this.id
  name        = "$default"
  auto_deploy = true

  # The edge throttle is the outer cost cap: shed load 429s here for free rather than burning Lambda invocations.
  default_route_settings {
    throttling_rate_limit  = var.throttle_rate
    throttling_burst_limit = var.throttle_burst
  }

  tags = var.tags
}

# Regional Web ACL for managed geo-blocking at the API Gateway stage. The rule only materializes when
# the country list is non-empty, so an env with no policy set stays effectively open; the Web ACL
# still exists so the stage's association is uniform across envs.
resource "aws_wafv2_web_acl" "geo" {
  name  = "oxide-${var.name}-geo"
  scope = "REGIONAL"

  default_action {
    allow {}
  }

  dynamic "rule" {
    for_each = length(var.geo_blocked_countries) > 0 ? [1] : []
    content {
      name     = "geo-block"
      priority = 1
      action {
        block {}
      }
      statement {
        geo_match_statement {
          country_codes = var.geo_blocked_countries
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "oxide-${var.name}-geo-block"
        sampled_requests_enabled   = true
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "oxide-${var.name}-webacl"
    sampled_requests_enabled   = true
  }

  tags = var.tags
}

resource "aws_wafv2_web_acl_association" "stage" {
  resource_arn = aws_apigatewayv2_stage.default.arn
  web_acl_arn  = aws_wafv2_web_acl.geo.arn
}
