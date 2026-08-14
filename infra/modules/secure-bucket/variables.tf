variable "name" {
  description = "Bucket name (globally unique). Convention: `oxide-<deployment-env>-<purpose>`."
  type        = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.name))
    error_message = "name must be a DNS-compatible bucket name (3-63 chars, lowercase, digits, dot, hyphen)."
  }
}

variable "kms_key_arn" {
  description = "ARN of the KMS key used for server-side encryption. Required — we don't fall back to AES256 so audit logs always tie back to a customer-managed key rotation."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/", var.kms_key_arn))
    error_message = "kms_key_arn must be a fully-qualified KMS key ARN."
  }
}

variable "log_bucket_name" {
  description = "If non-empty, S3 server-access logs are delivered to this bucket. Leave empty to disable logging (acceptable for ephemeral content; document the rationale in the consumer module)."
  type        = string
  default     = ""
}

variable "log_prefix" {
  description = "Object-key prefix inside the log bucket. Defaults to `<name>/` so multiple sources don't collide."
  type        = string
  default     = ""
}

variable "force_destroy" {
  description = "Delete all object versions when the bucket is destroyed. Enable only for disposable environments."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Additional tags to apply to the bucket. The provider-level default_tags are merged in by AWS."
  type        = map(string)
  default     = {}
}
