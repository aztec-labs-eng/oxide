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
  type = string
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

variable "token_symbol" {
  description = "ERC-20 symbol the observer publishes as oxide.l1_observer.token_symbol. The escrow-drop alarm needs it; empty skips that alarm."
  type        = string
  default     = ""
}

variable "escrow_drop_alarm_tokens" {
  description = "Drop in portal escrow, in tokens, from one hour to the next that makes the escrow-drop alarm active."
  type        = number
}

variable "subsidy_low_alarm_tokens" {
  description = "Deposit or withdrawal subsidy balance, in tokens, below which the subsidy alarm is active."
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

variable "proven_stall_alarm_minutes" {
  description = "Minutes without an advance of a current rollup's proven checkpoint that make the proving alarm active."
  type        = number
}

variable "fpc_unfunded_alarm_hours" {
  description = "Hours without an FPC funder Funded event, while a funder offers a caller bounty, that make the FPC alarm active."
  type        = number
}
