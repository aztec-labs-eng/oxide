# `mitch` env in the dev account (694559095512), us-east-1 — pending retirement
# (see migration/staging-cutover.md; `dev` absorbs its anvil role).
#
# DESTROY-ONLY. The config assumes one env per account, so a plan/apply for
# mitch would try to create dev's account singletons (state backend,
# ci-readonly) and bare-named ECR/deploy-role resources that collide with
# dev's. `terraform destroy -var-file=envs/mitch.tfvars` is fine — it removes
# what mitch's state actually holds (its live resources carry `-mitch`
# suffixes from the co-resident layout they were created under). State key:
# `oxide-infra/mitch/terraform.tfstate` in dev's state bucket.

account_id   = "694559095512"
env_name     = "mitch"
region       = "us-east-1"
ec2_key_name = "oxide-tee-mitch"
l1_chain_id  = "31337" # local anvil (migration harness)
