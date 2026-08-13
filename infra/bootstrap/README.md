# bootstrap

One consolidated Terraform root that stands up everything durable and
version-independent for an oxide account/env. Applied once per account, rarely
re-applied, always by hand by an SSO Admin.

## What it creates

- **Nothing for the state backend.** The bucket `oxide-infra-tfstate-<account-id>` and its KMS key
  `alias/oxide-infra-tfstate` are created by `scripts/state-backend.sh`, deliberately outside this
  root — see "The state backend is not Terraform's" below. This root only reads them.
- **Account guard + default tags** — a plan-time assertion that the assumed
  account matches the tfvars, and the shared default tag set
  (`../modules/oxide-account`). Account-LEVEL settings (EBS default encryption,
  the S3 account public-access block, the GitHub OIDC provider) are owned
  outside oxide-infra by whoever owns the account — see Prerequisites.
- **IAM** — `oxide-deploy` (the scoped deploy role + a permissions boundary that
  denies all IAM-write); `oxide-ci-readonly` (read-only, for plan-only CI); the
  `oxide-tee-<deployment-env>-host`, `oxide-svc-<deployment-env>-host`, and `oxide-relayer-<deployment-env>-host` roles +
  instance profiles. Both OIDC roles trust the account's pre-existing GitHub OIDC provider
  (read via a data source, never created here). There is
  **no Admin OIDC role** — this root is applied by hand (see below).
- **App KMS key** `alias/oxide-<deployment-env>` — encrypts the S3 buckets, ECR repos,
  Secrets Manager secrets, and the host root volumes. Its key policy grants
  `cloudfront.amazonaws.com kms:Decrypt`, scoped to the two S3-backed distributions.
- **ECR** — `oxide-tee`, `oxide-tee-proxy`, `oxide-account-service`,
  `oxide-resolver-service`, `oxide-relayer` (immutable tags, CMK-encrypted).
- **Deployment-env manifest + static site** — `oxide-deployment-env-manifest-<deployment-env>` and
  `oxide-registration-ui-<deployment-env>`, each private behind CloudFront with OAC;
  `oxide-deploy` is the writer.
- **Secret slots** — seeded out-of-band, `oxide-deploy` the only reader:
  `oxide/<deployment-env>/{portal-deployer-key,l1-rpc-url,etherscan-api-key}` plus the deployment-env-level
  account-service / resolver-service / relayer secrets
  `oxide/<deployment-env>/{domain-owner-key,pimlico-api-key,pimlico-sponsorship-policy-id,paymaster-signer-key,bundler-key}`,
  `oxide/<deployment-env>/{resolver-record-owner-key,resolver-circuit-key,prover-node-url}`.
  The relayer's L1 signing key is version-scoped SSM, not a deployment env secret (see below).
- **TEE host substrate** — the host role + instance profile (`tee-host-role`); the
  fleet module owns the host security group and bakes the host AMI.
  **No running instance** — the per-version deploy creates its own launch template + ASG.
- **Service host substrate** — a second launch template + security group + host
  role/instance profile for the off-chain HTTP services (account-service + resolver-service),
  plus a stable Elastic IP. **No running instance** — the deployment env deploy launches one host
  and associates the EIP. The host SG admits the resolver port from CloudFront origin
  ranges only and the account port publicly (testnet posture).
- **Relayer host substrate** — a third launch template + security group (egress-only + SSH)
  - host role/instance profile for the per-version relayer hosts. **No running instance** —
    the per-version relayer step launches one small host per version
    (`oxide-relayer-<deployment-env>-<version>-host`); the version teardown terminates it.
- **Shared SSM** — `/oxide/<deployment-env>/l1/chain-id` plus the `/oxide/<deployment-env>/shared/*` handles
  the deploys read at runtime: ECR URIs (incl. the service repos), CloudFront IDs,
  the resolver/account service URLs, bucket names, the svc/relayer host launch-template
  ids, the svc-host EIP allocation id, the TEE host AMI id, instance-profile arns,
  deploy-role arn.

## What it does NOT manage

Runtime-owned SSM stays out of Terraform so the deploy role's `put-parameter`
writes don't fight state:

- The **shared L1 deploy** writes `/oxide/<deployment-env>/l1/{test-token-address,cert-manager,nitro-validator}`.
- The **deployment-env-level deploy** (`deploy/deploy-deployment-env`) writes the shared contract handles
  `/oxide/<deployment-env>/shared/{registry,paymaster,account-factory,resolver-proof-verifier,deposit-fee-store,entry-point,ens-domain,ens-registry,ens-node}`,
  launches the service host, associates its EIP, and publishes the `shared` block of `<deployment-env>.json`.
- The **per-version deploy** seeds `/oxide/<deployment-env>/versions/<version>/{rollup-version,aztec-node-url,aztec-deployment,relayer-key,relayer-address}`
  and writes outputs `/oxide/<deployment-env>/versions/<version>/{portal,l2-token,pcr0,verifiers,enclave-url}`.

It also never touches org-level resources (the AWS Org root, Identity Center,
org CloudTrail/StackSets) — those belong to the management account.

## Standing up a whole account

This root is the first of eight steps, and the rest are spread across four more scripts and a second
Terraform root. `infra/scripts/bringup.sh` runs the whole sequence in order, with a typed
confirmation before anything that mints a key or broadcasts a transaction:

```bash
AWS_PROFILE=oxide-sandbox infra/scripts/bringup.sh --deployment-env sandbox --version v1
AWS_PROFILE=oxide-sandbox infra/scripts/bringup.sh --deployment-env sandbox --version v1 --plan
```

It is resumable (`--from` / `--to` / `--only`), which matters because one step is a wait on a human
funding an address. Everything below still works by hand — the script delegates to these same
scripts rather than reimplementing them, so this document stays the reference for what each does.

## Prerequisites

1. AWS profile with `AdministratorAccess` SSO on the target account:

   ```bash
   export AWS_PROFILE=oxide
   aws sts get-caller-identity   # confirm the 12-digit account id
   ```

2. Terraform pinned to the version in `versions.tf` (the `infra-bootstrap.yml`
   workflow pins the same). Mismatched minors rewrite the S3 state to a format
   the workflow can't read.

3. The TEE host EC2 key pair (referenced by name; created out-of-band):

   ```bash
   aws ec2 create-key-pair --key-name oxide-tee-<deployment-env> --profile $AWS_PROFILE \
       --query KeyMaterial --output text > ~/.ssh/oxide-tee-<deployment-env>.pem \
     && chmod 600 ~/.ssh/oxide-tee-<deployment-env>.pem
   ```

4. The account's GitHub OIDC provider (`token.actions.githubusercontent.com`).
   It is account-level provisioning owned outside oxide-infra — the obsidion
   layer provides it in a shared account; in an oxide-dedicated account create
   it out-of-band once:

   ```bash
   aws iam create-open-id-connect-provider --profile $AWS_PROFILE \
     --url https://token.actions.githubusercontent.com \
     --client-id-list sts.amazonaws.com \
     --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1
   ```

   The bootstrap reads it via a data source and fails loudly if it is absent.

## The state backend is not Terraform's

The bucket and KMS key that hold this account's state are created by `scripts/state-backend.sh`,
which `scripts/bootstrap.sh` calls before every apply. It is idempotent, and it re-asserts and
verifies versioning, SSE with the CMK, bucket keys, all four public-access blocks and
BucketOwnerEnforced on every run.

They used to be resources in this root, which meant it managed the storage its own state lived in.
That bought two problems:

- **Bring-up needed a local-state apply** followed by `terraform init -migrate-state`. Between the
  two, the only copy of an account's state was a file on somebody's laptop.
- **Teardown was impossible.** `secure-bucket` pins `prevent_destroy`, so `terraform destroy` here
  did not leave the bucket standing — it failed the plan outright. An environment meant to be
  rebuilt on a loop could not be taken down at all.

Owning the backend outside Terraform inverts both. Bring-up and teardown are mirror images: the
bucket is there before the first `init`, and `terraform destroy` runs to completion because the root
no longer manages what it writes to.

The cost, stated plainly: those resources no longer appear in a plan or in checkov. `state-backend.sh`
carries the settings `secure-bucket` applied, and fails loudly on drift, which is the mitigation —
not an equivalent.

Deleting the backend is not automated. Emptying a versioned state bucket is the last step of tearing
an account down, and it stays a decision rather than a flag.

## First apply

```bash
cd infra
DEPLOYMENT_ENV_NAME=<deployment-env> scripts/bootstrap.sh
```

There is one path, not two — the same command on a fresh account and on the hundredth re-apply. By
hand it is:

```bash
infra/scripts/state-backend.sh                 # create if absent, verify either way
cd bootstrap
terraform init -reconfigure \
  -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
  -backend-config="key=oxide-infra/<deployment-env>/terraform.tfstate" \
  -backend-config="region=<region>"
terraform plan  -var-file=deployment-envs/<deployment-env>.tfvars -out plan.bin
terraform apply plan.bin
```

Locking is S3-native (`use_lockfile`), matching `infra/version`, `infra/deployment-env` and
`infra/keys`. The old `oxide-infra-tfstate-locks` DynamoDB table is dropped from state rather than
destroyed, so an account that has one keeps it, inert, until someone removes it by hand.

## Re-applying

Apply is always a hand-run local operation by an SSO Admin — there is no apply
workflow and no Admin role to assume. After the first migration, evolving the
bootstrap is:

```bash
cd bootstrap
terraform init -reconfigure \
  -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
  -backend-config="key=oxide-infra/<deployment-env>/terraform.tfstate" \
  -backend-config="region=<region>"
terraform plan  -var-file=deployment-envs/dev.tfvars -out plan.bin
terraform apply plan.bin
```

`scripts/bootstrap.sh` derives those three values from `deployment-envs/<deployment-env>.tfvars`, which is
why it is the safer way to re-apply: an `init` carrying another deployment env's bucket and key
targets that deployment env's state while planning against this deployment env's tfvars.

CloudTrail records the SSO identity that applied, so the audit trail is intact
without a CI apply path.

## Plan-only CI

`.github/workflows/infra-bootstrap.yml` runs `fmt` / `validate` / `plan` on PRs
(and on manual dispatch from `main`). It assumes the read-only `oxide-ci-readonly`
role — it can never apply. The target account id (for the role ARN and the state
bucket) is read from the selected `deployment-envs/<deployment-env>.tfvars`, so enabling a new deployment env in CI
needs only the first local apply to have created that account's `oxide-ci-readonly`
role and state backend.

No GitHub Environment or reviewers are needed — the job is read-only. The plan is
rendered to the run summary and uploaded as an artifact for review before you
hand-apply.

## Seed the secret values

Terraform creates the slots; values go in out-of-band so key material never
lands in state or plan output. `scripts/seed-secrets.sh` does all of these — it
prompts for the values (so they never hit shell history) and only creates the
deployment-env manifest object if it's absent (it accumulates deploy data and must not be
clobbered). The manual equivalent of the three human-provided secrets:

```bash
# Deployer EOA (32-byte hex). Capture the public address; fund it on the deployment env's L1.
aws secretsmanager put-secret-value --profile $AWS_PROFILE \
  --secret-id oxide/dev/portal-deployer-key --secret-string '0x<32-byte-hex>'

# Single-node L1 RPC URL (must NOT be load-balanced — see main.tf).
aws secretsmanager put-secret-value --profile $AWS_PROFILE \
  --secret-id oxide/dev/l1-rpc-url --secret-string 'https://<provider>/<api-key>'

# Etherscan V2 API key — verifies deployed L1 contract source on the explorer.
aws secretsmanager put-secret-value --profile $AWS_PROFILE \
  --secret-id oxide/dev/etherscan-api-key --secret-string '<etherscan-v2-api-key>'

# Optional ProverNode RPC URL — enables relayer-triggered early withdrawal proofs.
aws secretsmanager put-secret-value --profile $AWS_PROFILE \
  --secret-id oxide/dev/prover-node-url --secret-string 'https://<prover-node-rpc>'
```

The deployment-env-level deploy needs service signing keys
(`{domain-owner,paymaster-signer,bundler,resolver-record-owner,resolver-circuit,relayer}-key`).
Generate them straight into Secrets Manager with admin creds (the deploy role can't write
secrets); it prints each derived address to fund:

```bash
# from yarn-project/
yarn workspace @oxide/scripts deploy:seed-deployment-env-keys --deployment-env <name>
```

`scripts/seed-secrets.sh` also prompts for these same slots if you'd rather paste your
own — do one or the other, not both.

Seed the deployment-env manifest object the per-version deploy appends to:

```bash
echo '{"schemaVersion":"3","versions":{}}' \
  | aws s3 cp - s3://oxide-deployment-env-manifest-dev/dev.json \
    --content-type application/json --sse aws:kms \
    --sse-kms-key-id alias/oxide-dev --profile $AWS_PROFILE
```

## Next: shared L1 deploy

With the secrets seeded and the deployer EOA funded, stand up the shared,
version-independent L1 contracts (token, cert manager / validator) and
publish their SSM handles. This is the next hand-run step and is documented in
the header of [`../scripts/shared-l1.sh`](../scripts/shared-l1.sh):

```bash
scripts/shared-l1.sh --plan     # dry run (guards + fork simulation)
scripts/shared-l1.sh            # broadcast + verify, then write /oxide/<deployment-env>/l1/*
```

Only after this do the per-version deploys have the shared handles they read
from SSM.

## Next: environment deploy

With the shared L1 handles in place and the deployment env signing keys seeded + funded
(deployer, resolver-record-owner, and bundler on the deployment env's L1; the Paymaster
staked in the EntryPoint), stand up the version-independent layer — the deployment env
contracts (AccountRegistry, Paymaster, AccountFactory, DepositFeeStore + resolver-proof
verifier), the ENS resolver wiring, the resolver record, and the off-chain
services:

```bash
deploy/deploy-deployment-env --deployment-env <name> --ens-domain <name> --ens-registry <ens-v2-registry>
```

It launches the service host, associates its EIP, and publishes the `shared`
block of `<deployment-env>.json`. The deployer key
must own the ENS name; the canonical v0.8 EntryPoint must already exist on the
chain. The resolver-service starts only at the first per-version deploy (it needs
that version's L2 SIPABroadcaster config). See the header of
[`../../deploy/deploy-deployment-env`](../../deploy/deploy-deployment-env).

## Adding a new deployment env (staging / prod)

1. Provision (or pick) the target account; capture its 12-digit id. An account
   shared with non-oxide workloads works as-is — oxide-infra manages nothing
   account-level (see `deployment-envs/staging.tfvars` for a worked example). Make sure
   the account's GitHub OIDC provider exists (Prerequisites above).
2. Create `bootstrap/deployment-envs/<deployment-env>.tfvars` (account id, `deployment_env_name`, `ec2_key_name`,
   `l1_chain_id`) and the EC2 key pair.
3. Add `<deployment-env>` to the `env` choices in `infra-bootstrap.yml` and add the
   matching GitHub Environment for the deploy role's subject.
4. Run the first apply locally against the new account (state goes to that
   account's own `oxide-infra-tfstate-<account-id>` bucket; `scripts/bootstrap.sh`
   reads the account id and region from the tfvars, so the backend needs no edit).
5. Then follow the flow above for the deployment env: seed the secret values, the shared L1
   deploy, and the environment deploy.
