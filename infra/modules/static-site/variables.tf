variable "env_name" {
  description = "Environment slug. Shows up in the CloudFront distribution comment + tags."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be lowercase, start with a letter, 2-31 chars (letters/digits/hyphen)."
  }
}

variable "purpose" {
  description = "Short human-readable purpose (e.g. `registration-ui`). Used in tags + CloudFront comment for in-console identification."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,40}$", var.purpose))
    error_message = "purpose must be lowercase, 2-41 chars (letters/digits/hyphen), start with a letter."
  }
}

variable "bucket_name" {
  description = "Globally unique bucket name, normally including purpose, environment, and account."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,61}[a-z0-9]$", var.bucket_name))
    error_message = "bucket_name must be a DNS-compatible bucket name (3-63 chars, lowercase, digits, hyphen)."
  }
}

variable "kms_key_arn" {
  description = "KMS key ARN for bucket encryption (required by secure-bucket)."
  type        = string
}

variable "writer_role_arn" {
  description = "IAM role ARN allowed to sync content to the bucket. Writes are gated on `s3:x-amz-server-side-encryption = aws:kms`."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:role/", var.writer_role_arn))
    error_message = "writer_role_arn must be a fully-qualified IAM role ARN."
  }
}

variable "aliases" {
  description = "Custom DNS names attached to the CloudFront distribution. Default empty = use the auto-generated `*.cloudfront.net` domain. Setting aliases requires an ACM cert in us-east-1."
  type        = list(string)
  default     = []
}

variable "acm_certificate_arn" {
  description = "ARN of an ACM certificate in us-east-1 covering var.aliases. Empty = use the CloudFront-default cert. Required when aliases is non-empty."
  type        = string
  default     = ""
}

variable "default_root_object" {
  description = "Object returned for a request to `/` (e.g. `index.html`). Also the SPA fallback target when spa_fallback = true."
  type        = string
  default     = "index.html"
}

variable "spa_fallback" {
  description = "When true (default), 403/404 from S3 are rewritten to 200 + default_root_object so client-side routing works for deep links. Set false for sites that genuinely want 404 pages (e.g. doc generators)."
  type        = bool
  default     = true
}

variable "allow_writer_delete" {
  description = "When true (default), the writer role may DeleteObject (sync-style uploads of SPA assets). Set false for an overwrite-only writer that must never delete (e.g. the env registry)."
  type        = bool
  default     = true
}

variable "enforce_writer_kms_key_id" {
  description = "Deny object writes that do not explicitly name kms_key_arn. Enable for publishers that send the KMS key id header."
  type        = bool
  default     = false
}

variable "cors" {
  description = "When true, serve cross-origin reads from any web origin: `access-control-allow-origin: *` on every response and S3-answered preflight."
  type        = bool
  default     = false
}

variable "price_class" {
  description = "CloudFront price class. PriceClass_100 = NA + EU only (cheapest); 200 adds Asia; All is global."
  type        = string
  default     = "PriceClass_100"
  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.price_class)
    error_message = "price_class must be PriceClass_100 / PriceClass_200 / PriceClass_All."
  }
}

variable "log_bucket_name" {
  description = "Optional S3 access-log bucket. Passed through to secure-bucket."
  type        = string
  default     = ""
}

variable "force_destroy_bucket" {
  description = "Delete all site object versions during destroy. Enable only for disposable environments."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Tags applied to both the bucket and the distribution."
  type        = map(string)
  default     = {}
}
