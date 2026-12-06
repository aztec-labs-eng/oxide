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

variable "enable_certificate" {
  description = "Request and validate the wildcard cert. Requires the delegation from zk.money to be live."
  type        = bool
  default     = true
}

variable "staging_name_servers" {
  description = "NS set from aws/accounts/staging's name_servers output. Empty creates no delegation."
  type        = list(string)
  default = [
    "ns-344.awsdns-43.com.",
    "ns-1355.awsdns-41.org.",
    "ns-576.awsdns-08.net.",
    "ns-1720.awsdns-23.co.uk.",
  ]
}

variable "docs_domain_name" {
  description = "Host name of the public docs site. Must sit under domain_name, so the wildcard cert covers it."
  type        = string
  default     = "docs.oxide.zk.money"
}
