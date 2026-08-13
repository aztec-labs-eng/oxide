# The parallel rip-it-up account: a full env stood up and torn down repeatedly to exercise the
# deploy, the Terraform roots and the key machinery before dev or prod run them. Behaves like dev
# (see deployment_env_profile.ts); the differences are all about being disposable.
#
# account_id and region are also in infra/envs.json, which every other root reads; a check block in
# main.tf fails the plan if the two disagree.

account_id          = "REPLACE_WITH_SANDBOX_ACCOUNT_ID"
deployment_env_name = "sandbox"
region              = "us-east-1"
ec2_key_name        = "oxide-tee-sandbox" # bootstrap.sh creates the key pair if missing
l1_chain_id         = "11155111"          # Sepolia

svc_host_instance_type = "t3.2xlarge"

# Secret slots free their names on destroy instead of holding them for the AWS recovery window. This
# env is rebuilt constantly and a 30-day name reservation would block the next bring-up; every other
# env keeps the default.
secret_recovery_window_days = 0
