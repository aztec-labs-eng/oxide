variable "aws_region" { type = string }
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "relayer_id" {
  type = string
  validation {
    # The relayer_id grammar of tools/deploy/src/lib/unit_id.ts.
    condition     = can(regex("^[a-z]{1,4}-v[1-9][0-9]*$", var.relayer_id)) && length(var.relayer_id) <= 32
    error_message = "relayer_id must be 1-4 lowercase letters followed by -vN, at most 32 characters."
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
