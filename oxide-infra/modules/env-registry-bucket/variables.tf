variable "env" {
  description = "Environment slug. Used in tags + CloudFront comment so the distribution is identifiable in the console."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env))
    error_message = "env must be lowercase, start with a letter, 2-31 chars (letters/digits/hyphen)."
  }
}

variable "bucket_name" {
  description = "S3 bucket name. Convention: `oxide-env-registry-<env>`. The OPA s3.rego whitelist hard-codes these names as the only allowed-to-be-public S3 buckets (escape hatch we don't currently use, since CloudFront-with-OAC keeps the bucket itself private)."
  type        = string
  validation {
    condition     = can(regex("^oxide-env-registry-[a-z][a-z0-9-]{0,40}$", var.bucket_name))
    error_message = "bucket_name must be `oxide-env-registry-<env>` so the OPA whitelist matches."
  }
}

variable "kms_key_arn" {
  description = "KMS key ARN for the bucket (required by secure-bucket). Must be a CMK ARN; AES256 is not accepted."
  type        = string
}

variable "writer_role_arn" {
  description = "IAM role ARN allowed to PutObject + ListBucket. This is the `oxide-cd-dev` role (or its staging/prod equivalent). Writes are gated on `s3:x-amz-server-side-encryption = aws:kms`."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:role/", var.writer_role_arn))
    error_message = "writer_role_arn must be a fully-qualified IAM role ARN."
  }
}

variable "log_bucket_name" {
  description = "Optional S3 access-log bucket. Passed through to secure-bucket."
  type        = string
  default     = ""
}

variable "aliases" {
  description = "Custom DNS names attached to the CloudFront distribution (e.g. [\"registry.dev.oxide.example\"]). Default empty = use the auto-generated `*.cloudfront.net` domain only. Setting aliases requires an ACM cert in us-east-1 (var.acm_certificate_arn)."
  type        = list(string)
  default     = []
}

variable "acm_certificate_arn" {
  description = "ARN of an ACM certificate in us-east-1 covering var.aliases. Default empty = use the CloudFront-default cert (TLSv1 minimum). When set, minimum protocol is bumped to TLSv1.2_2021."
  type        = string
  default     = ""
}

variable "price_class" {
  description = "CloudFront price class. PriceClass_100 = NA + EU only (cheapest); PriceClass_200 adds Asia; PriceClass_All is global."
  type        = string
  default     = "PriceClass_100"
  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.price_class)
    error_message = "price_class must be one of PriceClass_100 / PriceClass_200 / PriceClass_All."
  }
}

variable "tags" {
  description = "Tags applied to both the bucket and the CloudFront distribution."
  type        = map(string)
  default     = {}
}
