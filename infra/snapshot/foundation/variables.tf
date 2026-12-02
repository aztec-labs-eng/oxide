variable "aws_region" { type = string }
variable "environment" {
  description = "Deployment env whose shared network the hosts use, for example v6-prod."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "log_retention_days" {
  type    = number
  default = 30
}
variable "archive_public_read" {
  description = "Serve the archive bucket to anyone through a CloudFront distribution."
  type        = bool
  default     = false
}
