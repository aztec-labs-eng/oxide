# oxide-prod

Placeholder for Phase 10. Activate by:

1. Requesting the `oxide-prod` sub-account from `joe@aztec-labs.com`.
2. Copying `terraform/envs/dev/{versions.tf,main.tf,outputs.tf}` here, replacing `account_id`, pointing the OIDC trust at the prod tag namespaces (`*-v*` without `-rc`), and adding the multisig-signer GitHub identities to the GHA `environment: prod` reviewers list.
3. Running `terraform init -migrate-state` against the shared state bucket once the account is reachable via the AWS SSO portal.
