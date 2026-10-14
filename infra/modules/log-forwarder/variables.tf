variable "env_name" {
  description = "Environment name (dev/staging/prod)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.env_name))
    error_message = "env_name must be a short lowercase slug."
  }
}

variable "account_id" {
  description = "AWS account id, used to scope the CloudWatch Logs invoke permission."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account id."
  }
}

variable "region" {
  description = "Region, used to scope the CloudWatch Logs invoke permission."
  type        = string
}

variable "vpc_id" {
  description = "VPC the forwarder's security group attaches to. It must be the collector's VPC."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnet ids the forwarder runs in. The collector's ingress must allow their CIDRs."
  type        = list(string)
  validation {
    condition     = length(var.subnet_ids) > 0
    error_message = "at least one subnet is required."
  }
}

variable "collector_security_group_id" {
  description = "Security group of the OTel collector. The forwarder's only egress goes to it."
  type        = string
}

variable "collector_port" {
  description = "OTLP/HTTP port of the OTel collector."
  type        = number
  default     = 4318
}

variable "collector_logs_url" {
  description = "Full OTLP/HTTP logs URL of the OTel collector."
  type        = string
}

variable "excluded_log_group_names" {
  description = "Exact names of the log groups not to forward, in addition to the forwarder's own group."
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Additional tags. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}
