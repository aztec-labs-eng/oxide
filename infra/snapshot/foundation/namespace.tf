resource "terraform_data" "namespace" {
  input            = { environment = var.environment }
  triggers_replace = [var.environment]
  lifecycle { prevent_destroy = true }
}
