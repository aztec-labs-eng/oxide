variable "env_name" {
  description = "Environment name (dev/staging/prod)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.env_name))
    error_message = "env_name must be a short lowercase slug."
  }
}

variable "account_id" {
  description = "AWS account id."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account id."
  }
}

variable "region" {
  description = "AWS region."
  type        = string
}

variable "vpc_id" {
  description = "The collector's VPC."
  type        = string
}

variable "subnet_ids" {
  description = "Subnets the forwarder runs in."
  type        = list(string)
  validation {
    condition     = length(var.subnet_ids) > 0
    error_message = "at least one subnet is required."
  }
}

variable "collector_security_group_id" {
  description = "Collector security group."
  type        = string
}

variable "collector_port" {
  description = "Collector OTLP/HTTP port."
  type        = number
  default     = 4318
}

variable "collector_logs_url" {
  description = "Collector OTLP/HTTP logs URL."
  type        = string
}

variable "excluded_log_group_names" {
  description = "Log groups not to forward, besides the forwarder's own."
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Additional tags. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}
