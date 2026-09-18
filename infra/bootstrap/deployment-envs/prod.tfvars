# Prod env on Ethereum mainnet, us-east-1.
#
# State lives in this account's own bucket (oxide-infra-tfstate-<account_id>),
# key oxide-infra/prod/terraform.tfstate.
#
# Prerequisite for a DEDICATED oxide account: the GitHub OIDC provider
# (token.actions.githubusercontent.com) must exist before bootstrap — this root
# reads it via a data source and aborts if it is absent. Create it once:
#   aws iam create-open-id-connect-provider --profile $AWS_PROFILE \
#     --url https://token.actions.githubusercontent.com \
#     --client-id-list sts.amazonaws.com \
#     --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1
# Skip that if prod shares an account that already provides the provider.

account_id          = "432342420910"
deployment_env_name = "prod"
region              = "us-east-1"
ec2_key_name        = "oxide-tee-prod" # bootstrap.sh creates the key pair if missing
l1_chain_id         = "1"              # Ethereum mainnet
fleet_dns_enabled   = true
public_eifs_enabled = true

slack_workspace_id = "T8P21L9SL"
slack_channel_id   = "C0BV1RX5W2D"

svc_host_instance_type = "t3.2xlarge"

# Resolver gateway spend caps. At 5 requests/s and an 8 s worst-case resolve, the throttle admits 40 concurrent
# resolves plus the 50-request burst, inside the reserved concurrency of 100.
resolver_api_throttle_rate            = 5
resolver_gateway_reserved_concurrency = 100

# Always-on per-task router metrics; dev/staging toggle this by hand around load tests.
tee_fleet_container_insights = true

geo_blocked_countries = []

runtime_generations = ["next", "edf0c"]

# The portal token symbol that the L1 observer reads from the token contract.
l1_observer_token_symbol = "DAI"

global_otel_endpoint = "https://otel.aztec-labs.com"
