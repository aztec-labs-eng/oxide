variable "account_id" {
  type = string
}

variable "deployment_env_name" {
  type = string
}

variable "kms_key_arn" {
  type = string
}

variable "portal_token_symbol" {
  description = "Symbol of the ERC-20 token escrowed by the portals."
  type        = string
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
