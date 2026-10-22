resource "terraform_data" "namespace" {
  input            = { environment = var.environment, operator_id = var.operator_id }
  triggers_replace = [var.environment, var.operator_id]

  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = length("${local.short}-valkey") <= 40
      error_message = "The generated Valkey replication group ID exceeds 40 characters."
    }
    precondition {
      condition     = var.public_domain != var.origin_domain
      error_message = "The public and API origin domains must be different."
    }
  }
}
