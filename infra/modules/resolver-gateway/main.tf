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
  # The deployment creates this alias after Terraform provisions the API.
  alias_arn = "${local.function_arn}:live"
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

resource "aws_cloudwatch_metric_alarm" "resolver_gateway_failed_requests" {
  alarm_name        = "oxide-resolver-gateway-failed-requests-${var.deployment_env_name}"
  alarm_description = "The resolver returned a service failure to a user. The alarm excludes invalid, unknown-name, nonce-exhausted, and intentionally rate-limited requests, but includes a resolve addressed to a module this gateway does not answer for, which means the ENS record and the deployment disagree. Use the resolver outcome dashboard and Lambda logs to identify the dependency, proof, or record failure."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.failed_request_threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "failures"
    expression  = local.resolver_alarm_mi.failed_resolves
    period      = var.failed_request_window_minutes * 60
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# ---------- Resolver watcher alarms ----------

# The watcher is a systemd unit on the shared service host, not part of this gateway. Its alarms live here
# because they bind to the dimension sets and the WHERE filter that the resolver dashboard already defines.
resource "aws_cloudwatch_metric_alarm" "resolver_watcher_stalled" {
  alarm_name        = "oxide-resolver-watcher-stalled-${var.deployment_env_name}"
  alarm_description = "The resolver watcher has not completed an L1 poll within the allowed age. Funded SIPAs will not broadcast to L2. Check the collector heartbeat, then the watcher host logs, L1 RPC, and database."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.watcher_stall_threshold_seconds
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "age"
    expression  = local.resolver_alarm_mi.watcher_age
    period      = 60
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# The age alarm above detects a live process whose poll is stuck. This second alarm detects a stopped process.
# The bootstrap combines them and suppresses the service-specific alert when the shared collector is also down.
resource "aws_cloudwatch_metric_alarm" "resolver_watcher_telemetry_missing" {
  alarm_name        = "oxide-resolver-watcher-telemetry-missing-${var.deployment_env_name}"
  alarm_description = "No resolver watcher age metric has reached CloudWatch for ${var.watcher_telemetry_missing_minutes} minutes."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = var.watcher_telemetry_missing_minutes
  datapoints_to_alarm = var.watcher_telemetry_missing_minutes
  treat_missing_data  = "breaching"

  metric_query {
    id          = "age"
    expression  = local.resolver_alarm_mi.watcher_age
    period      = 60
    return_data = true
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_sdn_screener_down" {
  alarm_name        = "oxide-resolver-watcher-sdn-screener-down-${var.deployment_env_name}"
  alarm_description = "No SDN list age arrives for the resolver watcher. Either every watcher is down, or the telemetry path to CloudWatch is down. The query holds all versions in one series, so one reporting version keeps this alarm OK. A failed OFAC list download stops the watcher by design, and so does any other fatal fault. If every watcher is down, no SIPA is screened. First, look at the collector heartbeat on the resolver dashboard: a flat line means the metrics pipeline is down, not the watcher. Then read the ${local.watcher_log_group} log group and restart the unit. If the heartbeat is healthy and the watcher is running, check the host clock: the age is a clock subtraction, so a backward adjustment drives it below zero and also fires this alarm."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "breaching"

  metric_query {
    id          = "age"
    expression  = local.resolver_alarm_mi.sdn_list_age
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_broadcast_failures" {
  alarm_name        = "oxide-resolver-watcher-broadcast-failures-${var.deployment_env_name}"
  alarm_description = "The resolver failed to broadcast a funded SIPA or could not screen it. The deposit stays pending. Read the watcher logs, then check the L2 RPC, screening data, and the resolution-store record."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.watcher_broadcast_failure_threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "failures"
    expression  = local.resolver_alarm_mi.broadcast_failures
    period      = var.watcher_broadcast_failure_window_minutes * 60
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_fee_juice_low" {
  alarm_name        = "oxide-resolver-watcher-fee-juice-low-${var.deployment_env_name}"
  alarm_description = "The resolver watcher Fee Juice balance is below the funding threshold. SIPA broadcasts will stop when the balance is exhausted."

  comparison_operator = "LessThanThreshold"
  threshold           = var.fee_juice_low_threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "balance"
    expression  = local.resolver_alarm_mi.fee_juice
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_sipa_blocked" {
  alarm_name        = "oxide-resolver-watcher-sipa-blocked-${var.deployment_env_name}"
  alarm_description = "The resolver watcher blocked a SIPA resolution: a sanctioned address funded the SIPA or is its recovery address. This is a compliance event, not a fault. Record it. The SIPA stays blocked in the resolution store. This alarm can miss a block, so read the resolution store for the complete record."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "blocked"
    expression  = local.resolver_alarm_mi.sipa_blocked
    period      = 300
    return_data = true
  }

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

# The stage creates the alias and invoke permission after Terraform provisions the API.
resource "aws_apigatewayv2_integration" "this" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = local.alias_arn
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

# One line per API request, so an operator can find a failed resolve by time and status. The format leaves out the
# client IP and user agent: resolver logs carry no user identifiers.
resource "aws_cloudwatch_log_group" "access" {
  # checkov:skip=CKV_AWS_158:Access logs carry request IDs, routes, statuses and latencies only, so the default AWS-managed key is sufficient.
  name              = "/oxide/${var.deployment_env_name}/resolver-gateway-access"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.this.id
  name        = "$default"
  auto_deploy = true

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.access.arn
    format = jsonencode({
      requestId          = "$context.requestId"
      requestTime        = "$context.requestTime"
      httpMethod         = "$context.httpMethod"
      routeKey           = "$context.routeKey"
      status             = "$context.status"
      responseLength     = "$context.responseLength"
      responseLatency    = "$context.responseLatency"
      integrationStatus  = "$context.integrationStatus"
      integrationLatency = "$context.integrationLatency"
      errorMessage       = "$context.error.message"
    })
  }

  # The edge throttle is the outer cost cap: shed load 429s here for free rather than burning Lambda invocations.
  default_route_settings {
    throttling_rate_limit  = var.throttle_rate
    throttling_burst_limit = var.throttle_burst
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_unswept" {
  alarm_name        = "oxide-resolver-watcher-unswept-${var.deployment_env_name}"
  alarm_description = "A SIPA that the watcher broadcast still holds its deposit ${var.unswept_deposit_alarm_minutes} minutes after it was funded. The broadcast finalized on L2, so the deposit waits for a relayer to sweep it on L1. First, read the watcher log for 'broadcast finalized but not swept', then check that a relayer is executing L1 operations."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.unswept_deposit_alarm_minutes * 60
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "age"
    expression  = local.resolver_alarm_mi.unswept_age
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "operation_withdrawal_stuck" {
  alarm_name        = "oxide-resolver-withdrawal-unexecuted-${var.deployment_env_name}"
  alarm_description = "A withdrawal that a user broadcast on L2 has not settled on L1 for ${var.unexecuted_withdrawal_alarm_minutes} minutes: the L1 Outbox has not consumed its message. Either proving is stalled or no relayer executes it. First, check the proving alarm, then read the watcher log for the operation and check that a relayer is executing L1 operations."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.unexecuted_withdrawal_alarm_minutes * 60
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "value"
    expression  = local.resolver_alarm_mi.withdrawal_age
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "operation_swap_stuck" {
  alarm_name        = "oxide-resolver-swap-unexecuted-${var.deployment_env_name}"
  alarm_description = "A swap-on-withdraw operation has not settled on L1 for ${var.unexecuted_swap_alarm_minutes} minutes: its escrow was neither executed nor recovered. Funds can sit in the escrow. First, check the escrow balance on L1 and whether its withdrawal settled."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.unexecuted_swap_alarm_minutes * 60
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "value"
    expression  = local.resolver_alarm_mi.swap_age
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "operation_unverified" {
  alarm_name        = "oxide-resolver-operation-unverified-${var.deployment_env_name}"
  alarm_description = "The L1 operation monitor recorded an operation that it cannot track: the node no longer held its tx, or its withdrawal message was ambiguous. The operation can be stuck without an alarm. First, read the operation monitor log for the L2 tx hash and check it by hand."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "value"
    expression  = local.resolver_alarm_mi.unverified_ops
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "operation_monitor_stale" {
  alarm_name        = "oxide-resolver-operation-monitor-stale-${var.deployment_env_name}"
  alarm_description = "The L1 operation monitor has not completed a cycle for ${var.operation_monitor_stale_minutes} minutes, so the withdrawal and swap alarms cannot fire. First, read the operation monitor log on the watcher host, then check the Aztec node and the L1 RPC."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.operation_monitor_stale_minutes * 60
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "value"
    expression  = local.resolver_alarm_mi.monitor_age
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}
