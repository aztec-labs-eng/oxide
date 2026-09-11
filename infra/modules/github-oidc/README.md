# github-oidc

Mints the GitHub Actions OIDC identity provider in a single AWS account, then provisions one IAM role per pipeline that needs AWS access from CI. Each role's trust policy is locked to the oxide repo + a specific list of `sub` patterns — never bare `repo:OWNER/REPO:*`.

`account_id` is asserted at plan time, so reusing this module in `oxide-staging` / `oxide-prod` is just changing the variable.

## Usage

```hcl
module "github_oidc" {
  source       = "../../modules/github-oidc"
  account_id   = "694559095512"
  github_owner = "aztec-labs-eng"
  github_repo  = "oxide"

  roles = {
    "ci-readonly" = {
      description      = "PR validation jobs; read-only access to dev resources."
      subject_patterns = ["repo:aztec-labs-eng/oxide:pull_request"]
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/ReadOnlyAccess",
      ]
    }

    "cd-infra-dev" = {
      description      = "terraform apply against the dev deployment env on every merge to main."
      subject_patterns = ["repo:aztec-labs-eng/oxide:ref:refs/heads/main"]
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/AdministratorAccess",
      ]
    }
  }
}
```

## Safety rails

- A subject pattern ending in `:*` is refused at plan time. Forks-from-PRs already happen via `repo:OWNER/REPO:pull_request`; a ref-scoped pattern names an exact branch/tag, or `refs/heads/*` when the branch name is not known in advance (a dispatch onto a PR head branch). `refs/heads/*` still keeps the claim shape and the repo fixed, which a bare `:*` does not.
- Roles default to `managed_policy_arns = []`. An empty role is harmless but useless — supply a managed policy or inline policy explicitly.
- `max_session_duration` defaults to 1h. Bump only with a reason.
- Each role may carry an optional `permissions_boundary` ARN (default none, as the read-only CI roles are). The scoped per-version deploy role (`modules/deploy-role`) builds its role through this module and passes its boundary here.

## Verifying a deployed role from CI

A one-step assertion that the role works is in `terraform/test/github_oidc_assume.bats`. It uses `configure-aws-credentials@v4` from a throwaway workflow and asserts `aws sts get-caller-identity` returns the expected role ARN.
