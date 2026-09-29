provider "aws" {
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { "oxide:deployment-env" = var.deployment_env }
  }
}

variable "account_id" { type = string }
variable "deployment_env" { type = string }
variable "image" {
  description = "Observer image as a digest reference (<repository uri>@sha256:<digest>)."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must be a digest reference: <repository uri>@sha256:<64 hex>."
  }
}
variable "withdrawal_lookback_blocks" {
  description = "L2 blocks below the proven tip the observer scans for burns."
  type        = number
  default     = 20000
  validation {
    condition     = var.withdrawal_lookback_blocks >= 1 && floor(var.withdrawal_lookback_blocks) == var.withdrawal_lookback_blocks
    error_message = "withdrawal_lookback_blocks must be a positive integer."
  }
}
variable "withdrawal_stuck_after_seconds" {
  description = "Age of a proven, unclaimed burn, in seconds, from which the observer counts it as unclaimed."
  type        = number
  default     = 7200
  validation {
    condition     = var.withdrawal_stuck_after_seconds >= 1 && floor(var.withdrawal_stuck_after_seconds) == var.withdrawal_stuck_after_seconds
    error_message = "withdrawal_stuck_after_seconds must be a positive integer."
  }
}
variable "sipa_stuck_after_seconds" {
  description = "Age of a sweep broadcast, in seconds, from which the observer counts a SIPA that still holds a balance as unswept."
  type        = number
  default     = 3600
  validation {
    condition     = var.sipa_stuck_after_seconds >= 1 && floor(var.sipa_stuck_after_seconds) == var.sipa_stuck_after_seconds
    error_message = "sipa_stuck_after_seconds must be a positive integer."
  }
}
variable "sipa_row_ttl_seconds" {
  description = "Age, in seconds, after which the observer drops an open SIPA sweep row and logs it."
  type        = number
  default     = 1209600
  validation {
    condition     = var.sipa_row_ttl_seconds >= 1 && floor(var.sipa_row_ttl_seconds) == var.sipa_row_ttl_seconds
    error_message = "sipa_row_ttl_seconds must be a positive integer."
  }
}
variable "adopt_existing" {
  description = "True when the function oxide-l1-observer-<env> is in the account. The import blocks then import the function, its schedule, the schedule target and the invoke permission. Terraform skips an import whose target is already in state."
  type        = bool
  default     = false
}

data "aws_ssm_parameters_by_path" "observer" {
  path = "${local.shared}/l1-observer"
}

data "aws_ssm_parameter" "kms_key_arn" {
  name = "${local.shared}/kms-key-arn"
}

data "aws_ssm_parameter" "manifest_url" {
  name = "${local.shared}/deployment-env-manifest-url"
}

data "aws_ssm_parameter" "otel_endpoint" {
  name = "${local.shared}/otel/collector-endpoint"
}

locals {
  shared   = "/oxide/${var.deployment_env}/shared"
  observer = zipmap([for name in data.aws_ssm_parameters_by_path.observer.names : basename(name)], nonsensitive(data.aws_ssm_parameters_by_path.observer.values))
  name     = local.observer["function-name"]
  adopt    = var.adopt_existing ? toset(["existing"]) : toset([])

  # Labels that predate the desired-state deploy have no desired-runtime document, so the L2 checks skip them.
  # Remove a label from this list when it is retired from the manifest.
  l2_skip_labels = lookup({ prod = ["v2", "v3"] }, var.deployment_env, [])
}

resource "aws_lambda_function" "observer" {
  function_name                  = local.name
  description                    = "Publishes Oxide L1 protocol metrics and L2 chain checks."
  package_type                   = "Image"
  image_uri                      = var.image
  role                           = local.observer["execution-role-arn"]
  kms_key_arn                    = data.aws_ssm_parameter.kms_key_arn.insecure_value
  memory_size                    = 1024
  timeout                        = 120
  reserved_concurrent_executions = 1

  vpc_config {
    subnet_ids         = split(",", local.observer["subnet-ids"])
    security_group_ids = [local.observer["security-group-id"]]
  }

  environment {
    variables = {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL                = data.aws_ssm_parameter.manifest_url.insecure_value
      OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID               = "oxide/${var.deployment_env}/l1-rpc-url"
      OXIDE_L1_OBSERVER_STATE_PARAMETER                = "/oxide/${var.deployment_env}/runtime/l1-observer/state"
      OXIDE_L1_OBSERVER_VERSION                        = substr(split("@sha256:", var.image)[1], 0, 12)
      OXIDE_L1_OBSERVER_VERSIONS_PARAMETER_PREFIX      = "/oxide/${var.deployment_env}/versions"
      OXIDE_L1_OBSERVER_L2_SKIP_LABELS                 = join(",", local.l2_skip_labels)
      OXIDE_L1_OBSERVER_WITHDRAWAL_LOOKBACK_BLOCKS     = tostring(var.withdrawal_lookback_blocks)
      OXIDE_L1_OBSERVER_WITHDRAWAL_STUCK_AFTER_SECONDS = tostring(var.withdrawal_stuck_after_seconds)
      OXIDE_L1_OBSERVER_SIPA_STATE_BUCKET              = local.observer["state-bucket"]
      OXIDE_L1_OBSERVER_SIPA_STATE_KEY                 = "l1-observer/sipa-sweeps.json"
      OXIDE_L1_OBSERVER_SIPA_STUCK_AFTER_SECONDS       = tostring(var.sipa_stuck_after_seconds)
      OXIDE_L1_OBSERVER_SIPA_ROW_TTL_SECONDS           = tostring(var.sipa_row_ttl_seconds)
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT              = data.aws_ssm_parameter.otel_endpoint.insecure_value
    }
  }
}

resource "aws_cloudwatch_event_rule" "schedule" {
  name                = "${local.name}-schedule"
  schedule_expression = "rate(5 minutes)"
}

resource "aws_cloudwatch_event_target" "observer" {
  rule      = aws_cloudwatch_event_rule.schedule.name
  target_id = "l1-observer"
  arn       = aws_lambda_function.observer.arn
}

resource "aws_lambda_permission" "events" {
  statement_id  = "events-invoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.observer.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.schedule.arn
}

import {
  for_each = local.adopt
  to       = aws_lambda_function.observer
  id       = local.name
}

import {
  for_each = local.adopt
  to       = aws_cloudwatch_event_rule.schedule
  id       = "${local.name}-schedule"
}

import {
  for_each = local.adopt
  to       = aws_cloudwatch_event_target.observer
  id       = "${local.name}-schedule/l1-observer"
}

import {
  for_each = local.adopt
  to       = aws_lambda_permission.events
  id       = "${local.name}/events-invoke"
}
