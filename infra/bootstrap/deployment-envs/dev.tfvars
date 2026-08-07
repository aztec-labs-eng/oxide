# Dev account (694559095512), us-east-1. These match the variable defaults; the
# file exists so other envs can copy it and the infra-bootstrap.yml workflow can
# pass `-var-file=deployment-envs/<deployment-env>.tfvars` uniformly.

account_id          = "694559095512"
deployment_env_name = "dev"
region              = "us-east-1"
ec2_key_name        = "oxide-tee-dev"
l1_chain_id         = "11155111" # Sepolia

svc_host_instance_type = "t3.2xlarge"

# The svc host runs the watcher only, so the CCIP gateway is the Lambda fleet.
resolver_url_backend = "lambda"