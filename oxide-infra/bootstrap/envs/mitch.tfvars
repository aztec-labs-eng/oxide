# Isolated `mitch` env, co-resident in the dev account (694559095512), us-east-1. It exercises the
# oxide v4→v5 migration e2e against the local anvil harness (chain 31337), so it does not own this
# account's shared singletons: `dev` created the state backend, account baseline, GitHub OIDC
# provider, and ci-readonly role, and `mitch` reuses them. manage_account_globals=false makes `mitch`
# skip those and gives its account-global-named resources (ECR repos, deploy role) a `-mitch` suffix
# so they stay isolated from dev. Its own state lives under the env-scoped key
# `oxide-infra/mitch/terraform.tfstate`.

account_id             = "694559095512"
env_name               = "mitch"
region                 = "us-east-1"
ec2_key_name           = "oxide-tee-mitch"
manage_account_globals = false
