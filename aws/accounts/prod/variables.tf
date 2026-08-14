variable "account_id" {
  description = "12-digit AWS account ID this root targets — the oxide production account."
  type        = string
  default     = "432342420910"

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Provider region. Must match the prod fleet's ALBs — a cert only attaches in its own region."
  type        = string
  default     = "us-east-1"
}

variable "domain_name" {
  description = "Apex domain for this account's public hosted zone."
  type        = string
  default     = "oxide.zk.money"
}

# Off until `dig +short NS oxide.zk.money` resolves: ACM validation needs the delegation from
# zk.money, and otherwise parks the apply for 75 minutes.
variable "enable_certificate" {
  description = "Request and validate the wildcard cert. Requires the delegation from zk.money to be live."
  type        = bool
  default     = false
}

# Empty until aws/accounts/staging is applied. A delegation to nameservers that do not serve the zone
# is lame — resolvers get SERVFAIL rather than NXDOMAIN — so no record is better than a placeholder.
variable "staging_name_servers" {
  description = "NS set from aws/accounts/staging's name_servers output. Empty creates no delegation."
  type        = list(string)
  default     = []
}
