variable "account_id" {
  type = string
}

variable "deployment_env_name" {
  type = string
}

variable "kms_key_arn" {
  type = string
}

variable "region" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "l1_rpc_secret_arn" {
  description = "Secret that holds the L1 RPC URL for this observer. The bootstrap passes oxide/<env>/l1-metrics-rpc-url."
  type        = string
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "alarm_sns_topic_arn" {
  description = "SNS topic the observer alarms notify. Slack delivery goes through the EventBridge rules in the bootstrap alerting file."
  type        = string
  default     = ""
}

variable "deposit_subsidy_low_tokens" {
  description = "Deposit subsidy balance, in tokens, below which the deposit subsidy alarm is active."
  type        = number
}

variable "withdrawal_subsidy_low_tokens" {
  description = "Withdrawal subsidy balance, in tokens, below which the withdrawal subsidy alarm is active."
  type        = number
}

variable "fpc_funder_bounty_tokens" {
  description = "FPC funder caller bounty, in tokens, at or above which a conversion is clearly profitable for the relayer."
  type        = number
}

variable "fpc_funder_bounty_minutes" {
  description = "Minutes the FPC funder bounty must stay at or above the threshold before the stuck alarm is active."
  type        = number

  validation {
    condition     = var.fpc_funder_bounty_minutes >= 5 && var.fpc_funder_bounty_minutes <= 180 && var.fpc_funder_bounty_minutes % 5 == 0
    error_message = "fpc_funder_bounty_minutes must be a multiple of 5 from 5 to 180: the observer reports every 5 minutes, and a Metrics Insights alarm evaluates at most 3 hours of data."
  }
}

variable "token_symbol" {
  description = "Environment payout-token symbol used by the observer balance alarms. Empty leaves Metrics Insights alarms unfiltered and skips the escrow-drop alarm."
  type        = string
  default     = ""
}

variable "escrow_drop_alarm_tokens" {
  description = "Drop in portal escrow, in tokens, from one hour to the next that makes the escrow-drop alarm active."
  type        = number
}

variable "missing_alarm_minutes" {
  description = "Minutes without observer metrics that make the stopped-observer alarm active."
  type        = number
}

variable "lambda_error_alarm_count" {
  description = "Observer Lambda errors within 15 minutes that make the error alarm active."
  type        = number
}

variable "aztec_node_api_key_secret_arn" {
  description = "Secrets Manager ARN of the optional Aztec node API key the observer sends as x-api-key."
  type        = string
}

variable "check_failure_count" {
  description = "Failed L2 checks, within the failure window, that make the check alarm active. One run counts once per check that fails."
  type        = number
  default     = 2
}

variable "check_failure_minutes" {
  description = "Window, in minutes, in which the failed L2 checks are counted for the check alarm."
  type        = number
  default     = 30
}
