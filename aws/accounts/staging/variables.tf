variable "account_id" {
  description = "12-digit AWS account ID this root targets — the oxide staging account."
  type        = string
  default     = "469938015483"

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Provider region. Must match the staging fleet's ALBs — a cert only attaches in its own region."
  type        = string
  default     = "us-east-1"
}

variable "domain_name" {
  description = "Apex domain for this account's public hosted zone."
  type        = string
  default     = "staging.oxide.zk.money"
}

# Off until `dig +short NS staging.oxide.zk.money` resolves: ACM validation needs the delegation from
# oxide.zk.money, whose account does not exist yet, and otherwise parks the apply for 75 minutes.
variable "enable_certificate" {
  description = "Request and validate the wildcard cert. Requires the delegation from oxide.zk.money to be live."
  type        = bool
  default     = false
}
