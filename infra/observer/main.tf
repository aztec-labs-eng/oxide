provider "aws" {
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { "oxide:deployment-env" = var.deployment_env, Environment = var.deployment_env }
  }
}

variable "account_id" { type = string }
variable "deployment_env" { type = string }
variable "ssm_root" {
  description = "SSM root of the environment, from environments/profiles/<env>.json."
  type        = string
}
variable "manifest_url" {
  description = "Public deployment manifest, https://<domain>/v<major>/<env>/releases.json."
  type        = string
}
variable "image" {
  description = "Observer image as a digest reference (<repository uri>@sha256:<digest>)."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must be a digest reference: <repository uri>@sha256:<64 hex>."
  }
}
variable "withdrawal_lookback_blocks" {
  description = "L2 blocks below the proven tip the observer scans for withdrawals."
  type        = number
  default     = 20000
  validation {
    condition     = var.withdrawal_lookback_blocks >= 1 && floor(var.withdrawal_lookback_blocks) == var.withdrawal_lookback_blocks
    error_message = "withdrawal_lookback_blocks must be a positive integer."
  }
}
variable "withdrawal_stuck_after_seconds" {
  description = "Age of a proven, unclaimed withdrawal, in seconds, from which the observer counts it as unclaimed."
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
variable "claim_fpc_max_fee_per_l2_gas" {
  description = "ClaimFPC max fee per L2 and DA gas. Empty disables the fee headroom metric."
  type        = string
  default     = "10000000000000"
  validation {
    condition     = can(regex("^([1-9][0-9]*)?$", var.claim_fpc_max_fee_per_l2_gas))
    error_message = "claim_fpc_max_fee_per_l2_gas must be a positive integer or empty."
  }
}
variable "claim_fpc_fee_padding" {
  description = "Multiplier that the wallet applies to the min fee of a sponsored transaction."
  type        = number
  default     = 1.5
  validation {
    condition     = var.claim_fpc_fee_padding > 0
    error_message = "claim_fpc_fee_padding must be positive."
  }
}
variable "withdrawal_relayer_tip" {
  description = "Relayer tip of a withdrawal, in base units of the default token of each label, for the relayer break-even metric. One value applies to all labels."
  type        = string
  default     = "0"
  validation {
    condition     = can(regex("^[0-9]+$", var.withdrawal_relayer_tip))
    error_message = "withdrawal_relayer_tip must be a non-negative integer."
  }
}
variable "refund_relayer_tip" {
  description = "Relayer tip of a refund, in base units of the default token of each label, for the relayer break-even metric. One value applies to all labels."
  type        = string
  default     = "0"
  validation {
    condition     = can(regex("^[0-9]+$", var.refund_relayer_tip))
    error_message = "refund_relayer_tip must be a non-negative integer."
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

data "aws_ssm_parameter" "otel_endpoint" {
  name = "${local.shared}/otel/collector-endpoint"
}

locals {
  prefix   = "${var.ssm_root}/${var.deployment_env}"
  shared   = "${local.prefix}/shared"
  observer = zipmap([for name in data.aws_ssm_parameters_by_path.observer.names : basename(name)], nonsensitive(data.aws_ssm_parameters_by_path.observer.values))
  name     = local.observer["function-name"]
  adopt    = var.adopt_existing ? toset(["existing"]) : toset([])
}

resource "aws_lambda_function" "observer" {
  function_name                  = local.name
  description                    = "Publishes Oxide L1 protocol metrics and L2 chain checks."
  package_type                   = "Image"
  image_uri                      = var.image
  role                           = local.observer["execution-role-arn"]
  kms_key_arn                    = local.observer["kms-key-arn"]
  memory_size                    = 1024
  timeout                        = 120
  reserved_concurrent_executions = 1

  vpc_config {
    subnet_ids         = split(",", local.observer["subnet-ids"])
    security_group_ids = [local.observer["security-group-id"]]
  }

  environment {
    variables = {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL                = var.manifest_url
      OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID               = "oxide/${var.deployment_env}/shared/l1-metrics-rpc-url"
      OXIDE_L1_OBSERVER_STATE_PARAMETER                = "${local.prefix}/runtime/l1-observer/state"
      OXIDE_L1_OBSERVER_VERSION                        = substr(split("@sha256:", var.image)[1], 0, 12)
      OXIDE_L1_OBSERVER_DEPLOY_PARAMETER_PREFIX        = "${local.prefix}/deploy"
      OXIDE_L1_OBSERVER_AZTEC_NODE_API_KEY_SECRET_ID   = "oxide/${var.deployment_env}/shared/aztec-node-api-key"
      OXIDE_L1_OBSERVER_WITHDRAWAL_LOOKBACK_BLOCKS     = tostring(var.withdrawal_lookback_blocks)
      OXIDE_L1_OBSERVER_WITHDRAWAL_STUCK_AFTER_SECONDS = tostring(var.withdrawal_stuck_after_seconds)
      OXIDE_L1_OBSERVER_SIPA_STATE_BUCKET              = local.observer["state-bucket"]
      OXIDE_L1_OBSERVER_SIPA_STATE_KEY                 = "l1-observer/sipa-sweeps.json"
      OXIDE_L1_OBSERVER_SIPA_STUCK_AFTER_SECONDS       = tostring(var.sipa_stuck_after_seconds)
      OXIDE_L1_OBSERVER_SIPA_ROW_TTL_SECONDS           = tostring(var.sipa_row_ttl_seconds)
      OXIDE_L1_OBSERVER_CLAIM_FPC_MAX_FEE_PER_L2_GAS   = var.claim_fpc_max_fee_per_l2_gas
      OXIDE_L1_OBSERVER_CLAIM_FPC_FEE_PADDING          = tostring(var.claim_fpc_fee_padding)
      OXIDE_L1_OBSERVER_WITHDRAWAL_RELAYER_TIP         = var.withdrawal_relayer_tip
      OXIDE_L1_OBSERVER_REFUND_RELAYER_TIP             = var.refund_relayer_tip
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT              = data.aws_ssm_parameter.otel_endpoint.insecure_value
      LOG_JSON                                         = "1"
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
