data "terraform_remote_state" "foundation" {
  backend = "s3"
  config = {
    bucket = var.foundation_state_bucket
    key    = var.foundation_state_key
    region = var.aws_region
  }
}

resource "terraform_data" "input_guardrails" {
  input = local.foundation.vpc_id
  lifecycle {
    precondition {
      condition     = local.foundation.environment == var.environment && local.foundation.aws_region == var.aws_region && local.foundation.relayer_id == var.relayer_id
      error_message = "Runtime environment, region, and relayer ID must match the relayer foundation state."
    }
    precondition {
      condition     = contains(keys(local.relayer_host_ami_ids), var.aws_region)
      error_message = "No reviewed relayer host AMI is pinned for ${var.aws_region}; review and pin a regional AMI before deploying there."
    }
  }
}

# The relayer keeps SQLite state per Portal on the protected volume. Re-pinning within its L2 keeps the host
# identity; only the relayer ID is bound in Terraform state.
resource "terraform_data" "identity" {
  input            = { relayer_id = var.relayer_id }
  triggers_replace = [var.relayer_id]
  lifecycle { prevent_destroy = true }
}
