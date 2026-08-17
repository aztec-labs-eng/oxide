variable "role_name" {
  description = "Existing deploy role name. The role and boundary are owned by the bootstrap core state."
  type        = string
  default     = "oxide-deploy"
}

variable "account_id" {
  description = "12-digit AWS account ID this role lives in. Used to construct resource ARNs."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Region used to construct SSM / Secrets Manager / EC2 ARNs."
  type        = string
  default     = "us-east-1"
}

# A list of spaces rather than one prefix over the env. `/oxide/<env>` covers the resolver's and the
# relayer's spaces too, so granting it would have made the three deploy roles nominally separate and
# actually identical. The protocol names the four spaces it owns.
variable "ssm_path_prefixes" {
  description = "SSM parameter path prefixes the role can read/write, without trailing slashes (e.g. `/oxide/dev/shared`). Each expands to `<prefix>/*`."
  type        = list(string)
  validation {
    condition     = length(var.ssm_path_prefixes) > 0 && alltrue([for p in var.ssm_path_prefixes : can(regex("^/oxide/[a-z][a-z0-9-]{1,30}(/[a-z][a-z0-9-]{1,30})?$", p))])
    error_message = "each ssm_path_prefixes entry must look like /oxide/<env> or /oxide/<env>/<layer> (no trailing slash)."
  }
}

variable "readonly_ssm_parameter_arns" {
  description = "Individual SSM parameter ARNs the role may read but not write — the handles it takes from another layer."
  type        = list(string)
  default     = []
}

# Named secrets, not a prefix: the protocol's secrets are direct children of `oxide/<env>/`, so a
# prefix grant over them also covers `oxide/<env>/resolver/*`.
variable "secret_names" {
  description = "Secrets Manager secret names the role can read (e.g. `oxide/dev/l1-rpc-url`). Each expands to `<name>-*`, which is the six-character suffix AWS appends."
  type        = list(string)
  validation {
    condition     = alltrue([for n in var.secret_names : can(regex("^oxide/[a-z][a-z0-9-]{1,30}/[a-z0-9-]+$", n))])
    error_message = "each secret_names entry must look like oxide/<env>/<name>."
  }
}

variable "ecr_repository_arns" {
  description = "ARNs of the ECR repositories the role can push to / pull from."
  type        = list(string)
}

variable "manifest_bucket_arn" {
  description = "ARN of the env manifest S3 bucket."
  type        = string
}

variable "cloudfront_distribution_arns" {
  description = "CloudFront distribution ARNs the role can invalidate."
  type        = list(string)
}

variable "host_role_arn" {
  description = "ARN of the EC2 host role the deploy role may PassRole to ec2.amazonaws.com."
  type        = string
}

variable "fleet_bucket_arn" {
  description = "ARN of the TEE fleet EIF artifacts bucket."
  type        = string
  default     = ""
}

variable "fleet_route53_zone_arn" {
  description = "ARN of the public hosted zone where the fleet deploy may manage per-version A records. Empty disables fleet DNS writes."
  type        = string
  default     = ""

  validation {
    condition     = var.fleet_route53_zone_arn == "" || can(regex("^arn:aws:route53:::hostedzone/[A-Z0-9]+$", var.fleet_route53_zone_arn))
    error_message = "fleet_route53_zone_arn must be empty or an AWS Route 53 hosted-zone ARN."
  }
}

variable "router_task_role_arn" {
  description = "ARN of the fleet router ECS task role the deploy role may PassRole to ecs-tasks.amazonaws.com. Required when fleet_bucket_arn is set."
  type        = string
  default     = ""
}

variable "router_execution_role_arn" {
  description = "ARN of the fleet router ECS execution role the deploy role may PassRole to ecs-tasks.amazonaws.com. Required when fleet_bucket_arn is set."
  type        = string
  default     = ""
}

variable "registrar_role_arn" {
  description = "ARN of the fleet registrar Lambda role the deploy role may PassRole to lambda.amazonaws.com. Required when fleet_bucket_arn is set."
  type        = string
  default     = ""
}

variable "kms_key_arn" {
  description = "ARN of the CMK used for S3 SSE-KMS writes, Secrets Manager reads and ECR encryption. One key, because this role deploys one layer — the resolver and the relayer each hold their own."
  type        = string
}

variable "state_bucket_arn" {
  description = "ARN of the oxide-infra Terraform state bucket. The deploy applies the per-version roots, so it reads and writes their state objects and the S3 lock beside them. Empty = the deploy runs no Terraform."
  type        = string
  default     = ""
}

variable "state_key_prefix" {
  description = "Key prefix inside the state bucket the role may write, without leading or trailing slash (e.g. `oxide-infra/dev/versions`). The bucket is shared by all three trees and by the hand-applied bootstrap."
  type        = string
  default     = ""
  validation {
    condition     = var.state_key_prefix == "" || can(regex("^[a-z0-9][a-z0-9/-]*[a-z0-9]$", var.state_key_prefix))
    error_message = "state_key_prefix must have no leading or trailing slash."
  }
}
