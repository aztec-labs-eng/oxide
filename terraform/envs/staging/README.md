# oxide-staging

Placeholder for Phase 2. Activate by:

1. Requesting the `oxide-staging` sub-account from `joe@aztec-labs.com`.
2. Copying `terraform/envs/dev/{versions.tf,main.tf,outputs.tf}` here and updating the `account_id` (and any env-specific bits like the OIDC subject pattern).
3. Running `terraform init -migrate-state` against the shared state bucket once the account is reachable via the AWS SSO portal.
