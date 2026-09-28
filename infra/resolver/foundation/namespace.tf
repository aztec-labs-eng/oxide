resource "terraform_data" "namespace" {
  input            = { environment = var.environment, namestack_id = var.namestack_id }
  triggers_replace = [var.environment, var.namestack_id]

  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = length(local.name) <= 33
      error_message = "The environment and namestack_id produce a resource name too long for the Valkey replication group."
    }
  }
}
