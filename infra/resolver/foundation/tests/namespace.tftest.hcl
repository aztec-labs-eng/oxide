mock_provider "aws" {}
mock_provider "aws" { alias = "use1" }

variables {
  aws_region      = "eu-west-2"
  environment     = "dev"
  operator_id     = "rop-standalone-v6"
  zone_id         = "Z0123456789EXAMPLE"
  public_domain   = "resolver.example.test"
  origin_domain   = "resolver-origin.example.test"
  alarm_topic_arn = "arn:aws:sns:eu-west-2:123456789012:resolver-test"
}

run "standalone_v6_keeps_its_namespace" {
  command = plan
  plan_options { target = [terraform_data.namespace] }

  assert {
    condition     = terraform_data.namespace.input.operator_id == "rop-standalone-v6"
    error_message = "The existing operator ID must remain unchanged."
  }
  assert {
    condition     = local.name == "oxide-resolver-dev-rop-standalone-v6" && local.short == "oxide-resolver-de-f88c62"
    error_message = "The full namespace and its existing short resource prefix must remain unchanged."
  }
}

run "short_namespace_keeps_its_resource_prefix" {
  command = plan
  plan_options { target = [terraform_data.namespace] }
  variables { operator_id = "r" }

  assert {
    condition     = local.name == "oxide-resolver-dev-r" && local.short == local.name
    error_message = "A namespace that fits must keep its full resource prefix."
  }
}

run "maximum_operator_id_is_accepted" {
  command = plan
  plan_options { target = [terraform_data.namespace] }
  variables { operator_id = "rop-abcdefghijklmnopqrstuvwxyz12" }

  assert {
    condition     = terraform_data.namespace.input.operator_id == "rop-abcdefghijklmnopqrstuvwxyz12"
    error_message = "A valid 32-character operator ID must be accepted without renaming it."
  }
}
