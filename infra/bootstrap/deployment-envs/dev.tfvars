# Dev account (694559095512), us-east-1. These match the variable defaults; the
# file exists so other envs can copy it and the infra-bootstrap.yml workflow can
# pass `-var-file=deployment-envs/<deployment-env>.tfvars` uniformly.

account_id          = "694559095512"
deployment_env_name = "dev"
region              = "us-east-1"
ec2_key_name        = "oxide-tee-dev"
l1_chain_id         = "11155111" # Sepolia

slack_workspace_id = "T8P21L9SL"
slack_channel_id   = "C0BUU4DFEH2"

svc_host_instance_type = "t3.2xlarge"
runtime_generations    = ["next"]

global_otel_endpoint = "https://otel.aztec-labs.com"
