# Dev account (694559095512), us-east-1. These match the variable defaults; the
# file exists so other envs can copy it and the infra-bootstrap.yml workflow can
# pass `-var-file=deployment-envs/<deployment-env>.tfvars` uniformly.

account_id          = "694559095512"
deployment_env_name = "dev"
region              = "us-east-1"
ec2_key_name        = "oxide-tee-dev"
l1_chain_id         = "11155111" # Sepolia

svc_host_instance_type = "t3.2xlarge"
# ---------- Signing keys (keys/dev.keys.yaml) ----------

key_provisioning_role_arn = "" # REPLACE: the SSO Admin role this root is applied as
key_admin_role_arns       = [] # REPLACE: roles permitted to administer signing keys
