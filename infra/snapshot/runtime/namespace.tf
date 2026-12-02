resource "terraform_data" "namespace" {
  input            = { environment = var.environment, rollup_version = var.rollup_version }
  triggers_replace = [var.environment, var.rollup_version]
  lifecycle { prevent_destroy = true }
}
