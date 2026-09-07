variable "deployment_env_name" {
  description = "Environment slug. Shows up in the CloudFront distribution comment + tags."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.deployment_env_name))
    error_message = "deployment_env_name must be lowercase, start with a letter, 2-31 chars (letters/digits/hyphen)."
  }
}

variable "purpose" {
  description = "Short human-readable purpose (e.g. `deployment-env-manifest`). Used in tags + CloudFront comment for in-console identification."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,40}$", var.purpose))
    error_message = "purpose must be lowercase, 2-41 chars (letters/digits/hyphen), start with a letter."
  }
}

variable "bucket_name" {
  description = "S3 bucket name. Convention: `oxide-<purpose>-<deployment-env>` (e.g. `oxide-deployment-env-manifest-dev`). Globally unique."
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
  description = "IAM role ARN the bucket policy grants write access. That grant is conditional on `s3:x-amz-server-side-encryption = aws:kms`; a request that carries no encryption choice is covered by the bucket default encryption instead."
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
  description = "When true (default), the writer role may DeleteObject (sync-style uploads of SPA assets). Set false to withhold the DeleteObject grant from the writer (e.g. the deployment-env manifest). The bucket policy is one of two inputs to the effective permission; an identity policy on the writer role can still grant DeleteObject."
  type        = bool
  default     = true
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

variable "tags" {
  description = "Tags applied to both the bucket and the distribution."
  type        = map(string)
  default     = {}
}
