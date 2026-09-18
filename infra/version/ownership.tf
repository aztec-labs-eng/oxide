resource "terraform_data" "ownership" {
  input = {
    schema      = 1
    environment = var.deployment_env
    version     = var.version_name
  }
}
