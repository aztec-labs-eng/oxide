terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Customer-managed KMS key + alias, with a configurable deletion window and rotation
# on. The key policy is the caller's concern, because the two keys this repo
# creates attach it differently:
#   - Pass `policy_json` to set the policy inline (the simple root-only case,
#     e.g. the Terraform-state key).
#   - Leave it null to fall back to the AWS-managed default root policy and
#     attach an aws_kms_key_policy at the call site. That's required when the
#     policy must reference resources that themselves depend on this key, which
#     inline would form a create-time cycle. No caller needs that today: the app
#     keys admit CloudFront by source account, not by distribution ARN.
resource "aws_kms_key" "this" {
  description             = var.description
  deletion_window_in_days = var.deletion_window_in_days
  enable_key_rotation     = true
  policy                  = var.policy_json
}

resource "aws_kms_alias" "this" {
  name          = var.alias
  target_key_id = aws_kms_key.this.key_id
}
