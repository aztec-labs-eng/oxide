resource "terraform_data" "namespace" {
  input            = { environment = var.environment, operator_id = var.operator_id }
  triggers_replace = [var.environment, var.operator_id]

  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = length(local.name) <= 33
      error_message = "The environment and operator_id produce a resource name too long for the Valkey replication group."
    }
    precondition {
      condition     = var.public_domain != var.origin_domain
      error_message = "The public and API origin domains must be different."
    }
  }
}
