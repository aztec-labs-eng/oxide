tflint {
  required_version = ">= 0.50"
}

# AWS plugin: catches outdated instance types, unused declared resources,
# region-specific resource availability, deprecated arguments, etc.
plugin "aws" {
  enabled = true
  version = "0.41.0"
  source  = "github.com/terraform-linters/tflint-ruleset-aws"
}

# Core rules — enable the high-signal ones explicitly so the set we run in CI
# matches the set developers run locally.
config {
  call_module_type = "all"
}

rule "terraform_required_version" {
  enabled = true
}

rule "terraform_required_providers" {
  enabled = true
}

rule "terraform_unused_declarations" {
  enabled = true
}

rule "terraform_documented_outputs" {
  enabled = true
}

rule "terraform_documented_variables" {
  enabled = true
}

rule "terraform_naming_convention" {
  enabled = true
  format  = "snake_case"
}

rule "terraform_typed_variables" {
  enabled = true
}

rule "terraform_standard_module_structure" {
  enabled = true
}
