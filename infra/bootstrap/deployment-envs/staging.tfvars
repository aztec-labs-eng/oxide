# Staging env on Sepolia, in the obsidion account (469938015483, AWS profile
# `obsidion_staging`), us-east-1. The account is SHARED with the obsidion
# wallet's tiers (they run in eu-west-2; oxide stays in us-east-1 and every
# oxide resource name is oxide-prefixed). Account-level provisioning — the
# GitHub OIDC provider, EBS/S3 account baseline — is the obsidion layer's and
# is never managed here; the bootstrap reads the provider via a data source.
#
# Its state lives in this account's own bucket (oxide-infra-tfstate-469938015483),
# key `oxide-infra/staging/terraform.tfstate` — no collision with the account's
# obsidion-tfstate-* buckets.

account_id          = "469938015483"
deployment_env_name = "staging"
region              = "us-east-1"
ec2_key_name        = "oxide-tee-staging"
l1_chain_id         = "11155111" # Sepolia
fleet_dns_enabled   = true

slack_workspace_id = "T8P21L9SL"
slack_channel_id   = "C0BUJHBDUF9"

svc_host_instance_type = "t3.2xlarge"

runtime_generations = ["next"]

# The router log group exists because router tasks ran in this env.
tee_router_log_group_exists = true

# The portal token symbol that the L1 observer reads from the token contract.
l1_observer_token_symbol = "TST"
