# Prod-shaped plan of the signing-key stack against the real git-pinned kms modules, with the AWS
# provider mocked (no credentials in this environment). Placeholder tfvars are filled with
# syntactically valid fakes; the caller-identity mock matches account_id so the account guard holds.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "123456789012"
      arn        = "arn:aws:iam::123456789012:role/admin"
    }
  }
  mock_data "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }
  mock_data "aws_partition" {
    defaults = {
      partition  = "aws"
      dns_suffix = "amazonaws.com"
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json          = "{}"
      minified_json = "{}"
    }
  }
}

mock_provider "external" {}

variables {
  account_id             = "123456789012"
  env_name               = "prod"
  region                 = "us-east-1"
  ec2_key_name           = "oxide-tee-prod"
  l1_chain_id            = "1"
  svc_host_instance_type = "t3.2xlarge"

  key_provisioning_role_arn = "arn:aws:iam::123456789012:role/sso-admin"
  key_admin_role_arns       = ["arn:aws:iam::123456789012:role/key-admin"]
  human_signer_role_arns    = ["arn:aws:iam::123456789012:role/prod-deploy-operator"]
}

# The plan that used to die on github = null and github_role_arn.
run "prod_keys_plan" {
  command = plan

  plan_options {
    target = [
      terraform_data.signing_key_inputs,
      module.signing_key,
      module.signing_access,
      module.signing_key_ssm,
    ]
  }
}

# Empty human_signer_role_arns with a key that has no CI block and no workload role must fail on
# the named guard, not on the module's generic no-grantee error.
run "guard_names_missing_human_path" {
  command = plan

  variables {
    human_signer_role_arns = []
  }

  plan_options {
    target = [terraform_data.signing_key_inputs]
  }

  expect_failures = [terraform_data.signing_key_inputs]
}
