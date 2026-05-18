variable "account_id" {
  description = "AWS account ID this bootstrap targets. For Phase 0 this is 694559095512 (oxide-dev, formerly the Aztec Enclave account)."
  type        = string
  default     = "694559095512"
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Region for the state-backend resources. Phase 0 fixes this at us-east-1 (same region the existing oxide-tee-test CFN stack and StackSets run in)."
  type        = string
  default     = "us-east-1"
}

variable "state_bucket_name" {
  description = "Override for the S3 state-backend bucket name. Default is oxide-tfstate-<account-id>."
  type        = string
  default     = ""
}

variable "lock_table_name" {
  description = "DynamoDB lock table name."
  type        = string
  default     = "oxide-tfstate-locks"
}

variable "kms_alias" {
  description = "Alias for the KMS key that encrypts state-backend objects."
  type        = string
  default     = "alias/oxide-tfstate"
}
