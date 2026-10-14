terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
}

# Sends a copy of the account's CloudWatch logs to the env's OTel collector, which sends them to the global
# Aztec collector behind Grafana. CloudWatch stays the record: an account-level subscription filter policy
# pushes each log batch to this Lambda, and nothing in CloudWatch changes.
#
# Design choices, in brief:
#   - one account-level policy, not a filter for each log group: every env is its own account, so the policy
#     also covers the groups that the units create later. It is additive to log-group-level filters,
#   - the excluded groups are the forwarder's own group (a loop) and the collector's groups, whose export
#     errors and EMF documents must not go back into the collector,
#   - a plain Node file with no dependencies, packaged by Terraform, so no image or build step exists,
#   - delivery is at least once: a failed batch throws, and Lambda retries the asynchronous invocation.

locals {
  name      = "oxide-log-forwarder-${var.env_name}"
  log_group = "/aws/lambda/${local.name}"
}

data "archive_file" "forwarder" {
  type        = "zip"
  source_file = "${path.module}/log-forwarder.mjs"
  output_path = "${path.root}/.terraform/log-forwarder.zip"
}

# ---------- Execution role ----------

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = local.name
  description        = "Oxide log forwarder: its own log writes and VPC ENIs."
  assume_role_policy = data.aws_iam_policy_document.trust.json
  tags               = var.tags
}

data "aws_iam_policy_document" "execution" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.forwarder.arn}:*"]
  }

  statement {
    sid = "VpcEnis"
    actions = [
      "ec2:CreateNetworkInterface",
      "ec2:DescribeNetworkInterfaces",
      "ec2:DeleteNetworkInterface",
      "ec2:AssignPrivateIpAddresses",
      "ec2:UnassignPrivateIpAddresses",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "execution" {
  name   = "execution"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution.json
}

# ---------- Network ----------

# The forwarder talks only to the collector. The collector's ingress already allows the service subnets.
resource "aws_security_group" "forwarder" {
  name        = local.name
  description = "Oxide log forwarder Lambda egress to the OTel collector."
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = local.name })
}

resource "aws_vpc_security_group_egress_rule" "collector" {
  security_group_id            = aws_security_group.forwarder.id
  description                  = "OTLP/HTTP to the OTel collector."
  ip_protocol                  = "tcp"
  from_port                    = var.collector_port
  to_port                      = var.collector_port
  referenced_security_group_id = var.collector_security_group_id
}

# ---------- Function ----------

resource "aws_cloudwatch_log_group" "forwarder" {
  name              = local.log_group
  retention_in_days = 30
  tags              = var.tags
}

resource "aws_lambda_function" "forwarder" {
  function_name    = local.name
  description      = "Sends a copy of the account's CloudWatch logs to the OTel collector."
  role             = aws_iam_role.execution.arn
  runtime          = "nodejs24.x"
  handler          = "log-forwarder.handler"
  filename         = data.archive_file.forwarder.output_path
  source_code_hash = data.archive_file.forwarder.output_base64sha256
  timeout          = 30

  vpc_config {
    subnet_ids         = var.subnet_ids
    security_group_ids = [aws_security_group.forwarder.id]
  }

  environment {
    variables = { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = var.collector_logs_url }
  }

  tags       = var.tags
  depends_on = [aws_iam_role_policy.execution]
}

# ---------- Subscription ----------

resource "aws_lambda_permission" "logs" {
  statement_id   = "cloudwatch-logs-invoke"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.forwarder.function_name
  principal      = "logs.amazonaws.com"
  source_arn     = "arn:aws:logs:${var.region}:${var.account_id}:log-group:*"
  source_account = var.account_id
}

# CloudWatch Logs allows one account-level subscription filter policy for each Region, and the only selection
# criteria it accepts is a list of exact log group names that it does not apply to.
resource "aws_cloudwatch_log_account_policy" "forward" {
  policy_name = local.name
  policy_type = "SUBSCRIPTION_FILTER_POLICY"
  policy_document = jsonencode({
    DestinationArn = aws_lambda_function.forwarder.arn
    FilterPattern  = ""
  })
  selection_criteria = "LogGroupName NOT IN ${jsonencode(concat([local.log_group], var.excluded_log_group_names))}"

  depends_on = [aws_lambda_permission.logs]
}
