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
      condition     = local.foundation.environment == var.environment && local.foundation.aws_region == var.aws_region
      error_message = "Runtime environment and region must match the snapshot foundation state."
    }
    precondition {
      condition     = contains(keys(local.host_ami_ids), var.aws_region)
      error_message = "No reviewed snapshot host AMI is pinned for ${var.aws_region}; review and pin a regional AMI before deploying there."
    }
  }
}
