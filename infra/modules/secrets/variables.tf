variable "name" {
  description = "Secret name. Convention: `oxide/<deployment-env>/<purpose>` (e.g. `oxide/dev/portal-deployer-key`). The slash-delimited prefix groups secrets in the Secrets Manager console and lets IAM policies wildcard on a path."
  type        = string
  validation {
    condition     = can(regex("^oxide/[a-z][a-z0-9-]{0,30}/[a-z][a-z0-9/-]{0,200}$", var.name))
    error_message = "name must match `oxide/<deployment-env>/<purpose>` where env is lowercase 2-31 chars and purpose is lowercase slash-friendly."
  }
}

variable "description" {
  description = "Human-readable description. Required — shows up in the Secrets Manager console and in CloudTrail. Document what the secret IS, not what it's used for."
  type        = string
  validation {
    condition     = length(var.description) > 0
    error_message = "description must not be empty."
  }
}

variable "kms_key_arn" {
  description = "KMS key ARN for envelope encryption. Default empty = AWS-managed alias/aws/secretsmanager. Set a CMK ARN for envs that need key-level isolation or audit trails."
  type        = string
  default     = ""
}

variable "recovery_window_in_days" {
  description = "Days a deleted secret stays recoverable. 30 by default, 7 minimum, 0 to disable (immediate delete on destroy — only for ephemeral secrets)."
  type        = number
  default     = 30
}

variable "replica_regions" {
  description = "List of regions to replicate the secret into. Empty = no replication. Use for HA across regions; not needed for dev."
  type        = list(string)
  default     = []
}

variable "replica_kms_key_arns" {
  description = "Per-region KMS key ARNs for replicas. Map region → key ARN. Required for every region in replica_regions when kms_key_arn is set."
  type        = map(string)
  default     = {}
}

variable "allowed_reader_arns" {
  description = "Principal ARNs (roles, users) allowed to read the secret via the resource policy. Empty = no resource policy (identity-based IAM only). Use for cross-account reads or to lock down further than the default IAM stance."
  type        = list(string)
  default     = []
  validation {
    condition = alltrue([
      for arn in var.allowed_reader_arns : can(regex("^arn:aws:iam::[0-9]{12}:", arn))
    ])
    error_message = "Each reader ARN must be a fully-qualified IAM ARN (arn:aws:iam::<account>:...)."
  }
}

variable "tags" {
  description = "Tags applied to the secret."
  type        = map(string)
  default     = {}
}
