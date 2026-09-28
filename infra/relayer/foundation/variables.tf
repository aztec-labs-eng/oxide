variable "aws_region" { type = string }
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,15}$", var.environment))
    error_message = "environment must be 2-16 lowercase letters, digits, or hyphens, starting with a letter."
  }
}
variable "relayer_id" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,19}$", var.relayer_id))
    error_message = "relayer_id must be 2-20 lowercase letters, digits, or hyphens, starting with a letter."
  }
}
variable "vpc_cidr" {
  type = string
  validation {
    condition     = can(cidrnetmask(var.vpc_cidr)) && try(tonumber(split("/", var.vpc_cidr)[1]), 0) >= 16 && try(tonumber(split("/", var.vpc_cidr)[1]), 0) <= 24
    error_message = "vpc_cidr must be an IPv4 CIDR between /16 and /24."
  }
}
variable "availability_zones" {
  type = list(string)
  validation {
    condition     = length(var.availability_zones) == 2 && length(distinct(var.availability_zones)) == 2
    error_message = "Choose two distinct availability zones."
  }
}
variable "egress_tcp_ports" {
  type    = set(number)
  default = [443]
  validation {
    condition     = contains(var.egress_tcp_ports, 443) && alltrue([for port in var.egress_tcp_ports : port >= 1 && port <= 65535 && port == floor(port)])
    error_message = "egress_tcp_ports must include 443 and contain valid TCP ports."
  }
}
variable "log_retention_days" {
  type    = number
  default = 30
}
