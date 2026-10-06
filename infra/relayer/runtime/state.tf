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
      condition     = var.aws_region == "eu-west-2"
      error_message = "The relayer host AMI is pinned for eu-west-2; review and pin a regional AMI before deploying elsewhere."
    }
  }
}

# The relayer keeps its SQLite state per Portal on the protected volume, so moving to a new bridge keeps the host
# identity. Only the relayer ID is bound.
resource "terraform_data" "identity" {
  input            = { relayer_id = var.relayer_id }
  triggers_replace = [var.relayer_id]
  lifecycle { prevent_destroy = true }
}
