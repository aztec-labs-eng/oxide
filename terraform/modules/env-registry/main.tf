terraform {
  required_version = ">= 1.5.0"
}

locals {
  registry = {
    schema_version = var.schema_version
    envs           = var.envs
  }
}
