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

# Resolver gateway throttle. At 0.5 requests/s and an 8 s worst-case resolve, the throttle admits 4 concurrent
# resolves plus the 4-request burst, inside the `gatewayConcurrency` of 8 in `deployments/staging.json`.
resolver_api_throttle_rate  = 0.5
resolver_api_throttle_burst = 4

runtime_generations = ["next"]
