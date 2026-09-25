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

variable "deposit_subsidy_low_tokens" {
  description = "Deposit subsidy balance, in tokens, below which the deposit subsidy alarm is active."
  type        = number
}

variable "withdrawal_subsidy_low_tokens" {
  description = "Withdrawal subsidy balance, in tokens, below which the withdrawal subsidy alarm is active."
  type        = number
}

variable "fpc_funder_stuck_tokens" {
  description = "FPC funder balance, in tokens, at or above which the funder counts as unconverted. It matches the contract's minimum for a conversion."
  type        = number
}

variable "fpc_funder_stuck_hours" {
  description = "Hours the FPC funder balance must stay at or above the minimum before the stuck alarm is active."
  type        = number

  validation {
    condition     = var.fpc_funder_stuck_hours >= 1 && var.fpc_funder_stuck_hours <= 3
    error_message = "fpc_funder_stuck_hours must be 1 to 3: a Metrics Insights alarm evaluates at most 3 hours of data."
  }
}
