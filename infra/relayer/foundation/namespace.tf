resource "terraform_data" "namespace" {
  input            = { environment = var.environment, relayer_id = var.relayer_id }
  triggers_replace = [var.environment, var.relayer_id]
  lifecycle { prevent_destroy = true }
}
