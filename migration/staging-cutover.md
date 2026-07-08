# Staging cutover: re-homing the live Sepolia deployment

This runbook moves the live Sepolia deployment (the one zk.money talks to) out of the dev account (694559095512, profile `oxide`) into the staging env in the obsidion account (469938015483, profile `obsidion_staging`), then repurposes dev as the anvil-based env and retires `mitch`. zk.money keeps working throughout because nothing the wallet trusts lives in an AWS account: the OxidePortal, refund verifiers, CertManager/NitroValidator, and ERC20 stay on Sepolia, the OxideToken stays on Aztec, and enclave trust is chain-rooted (attestation against the AWS Nitro roots, then `getTeeBinding` + `isPcr0Approved` on the portal). Re-homing is therefore a state copy plus a fresh enclave registration — never a contract redeploy.

The staging account is shared with the obsidion wallet's own tiers (they run in eu-west-2; oxide stays in us-east-1). That sharing needs no special handling: oxide-infra manages nothing account-level anywhere — account-level provisioning (the GitHub OIDC provider, EBS/S3 account baseline) is the obsidion layer's, and the bootstrap just reads the provider via a data source.

## Hard gates, in order

1. **Wallet runtime-manifest support is released to users.** The cutover flips which env-registry manifest the wallet reads, so the installed wallet must resolve `enclaveUrl` / `portal` / `token` / `l2Token` at runtime from the manifest, with builds baking only the manifest URL + pinned version key (`OXIDE_ENV_PROFILES` on the obsidion side; the relayer reads the `OXIDE_ENV_REGISTRY_URL` / `OXIDE_VERSION` pair). Builds that baked the enclave IP die at dev teardown — accepted, there is nothing we can do for installed copies.
2. **The staging enclave must reproduce the live PCR0 bit-for-bit.** The v4 portal's ownership is renounced (`owner()` = `0x0` — the deploy flow renounces after approving the PCR0 set, locking the acceptable-image set), so `approveTeePcr0` can never be called again: a new PCR0 can never be approved on this portal. What still works post-renounce is permissionless re-registration of fresh enclave keys under an **already-approved** PCR0 — a rebuild at the same sources and portal context yields the same PCR0 by construction. Therefore the staging enclave steps must run from a worktree of the live v4 deploy's commit (the manifest's `gitSha`) with the staging deploy-tooling commits cherry-picked on top — tooling under `yarn-project/scripts` and `infra/` does not enter the enclave image, so the PCR0 is unaffected. **Verify before proceeding past 03-enclave:** the `pcr0` it reports must equal the live manifest's; if it differs, stop — registration will revert, and the recovery is fixing the build provenance, never a new portal (a fresh portal would orphan user funds).

## 1 — Stand up the staging env

```bash
# EC2 key pair for the TEE host launch template
aws ec2 create-key-pair --key-name oxide-tee-staging --profile obsidion_staging \
    --query KeyMaterial --output text > ~/.ssh/oxide-tee-staging.pem \
  && chmod 600 ~/.ssh/oxide-tee-staging.pem

# Account bootstrap (local-first state, migrated to oxide-infra-tfstate-469938015483).
# Update bootstrap/backend.s3.tf.disabled for the staging bucket/key first — the
# script guards on it.
ENV_NAME=staging AWS_PROFILE=obsidion_staging infra/scripts/bootstrap.sh
```

Review the plan before the apply confirms. Nothing account-level can appear in it (the bootstrap has no such resources); everything created must be oxide-prefixed. The plan fails loudly if the account's GitHub OIDC provider is missing — it exists here (obsidion-owned).

Then:

- Create the `staging` GitHub Environment on the oxide repo, with the `AWS_DEPLOY_ROLE_ARN` variable set to the value of `/oxide/staging/shared/deploy-role-arn`.
- Seed the secrets: `ENV_NAME=staging AWS_PROFILE=obsidion_staging infra/scripts/seed-secrets.sh` — the Sepolia `l1-rpc-url` (single-node provider, not load-balanced), a funded Sepolia `portal-deployer-key` (registration is permissionless on the ownerless portal, so any funded EOA works — reusing dev's value is simplest since it's already funded; dev's slot is named `bridge-deployer-key`), and the etherscan key.

## 2 — Re-home the deployment state

The import subcommand copies the chain-bound state — shared L1 handles plus the version's contract addresses and seed inputs — from dev's SSM into staging's, and refuses on a chain-id mismatch. `pcr0` / `enclave-url` / the L2 operator pair are deliberately not copied; staging's own enclave steps produce them.

```bash
# Ambient credentials target staging; the source is read via the oxide profile.
AWS_PROFILE=obsidion_staging deploy/deploy import --env staging --version v4 \
  --from-env dev --from-profile oxide --plan      # review the diff
AWS_PROFILE=obsidion_staging deploy/deploy import --env staging --version v4 \
  --from-env dev --from-profile oxide
```

## 3 — Stand up the staging enclave and publish staging.json

Contracts already exist, so the deploy skips 01-l1 / 02-l2 and runs the enclave half of the pipeline. Run these from the PCR0-reproducing worktree (gate 2): the live v4 deploy's `gitSha` with the staging deploy-tooling cherry-picked on top. Registration is additive on the portal — the dev enclave keeps serving while staging's comes up.

```bash
AWS_PROFILE=obsidion_staging deploy/deploy --env staging --version v4 --only build
AWS_PROFILE=obsidion_staging deploy/deploy --env staging --version v4 --from 03-enclave --to 06-relayer
AWS_PROFILE=obsidion_staging deploy/deploy --env staging --version v4 --only 08-smoke
```

03-enclave pushes the images to staging's ECR and launches the Nitro host — **check its reported `pcr0` against the live manifest's before continuing (gate 2)**; 04-register re-registers the new enclave keys under the already-approved PCR0 (permissionless — the portal is ownerless) and drives the L1→L2 registration message; 05-registry publishes `staging.json` from staging's registry bucket/CloudFront — **it must publish under the same pinned version key (`v4`) the wallet reads, or the wallet sees nothing** (it requires the version's relayer key to be seeded: `deploy/deploy seed --env staging --version v4 --relayer-key 0x…`, funded on Sepolia); 06-relayer launches the version's relayer host against staging.json; 08-smoke runs the deposit→claim→balance check.

Validate from the wallet side before any flip: point a dev build of the wallet at the staging.json URL and run a deposit/withdraw round trip.

## 4 — Flip the wallet, soak, tear down dev

1. Obsidion flips `OXIDE_ENV_PROFILES` to the staging.json URL (and sets the relayer's `OXIDE_ENV_REGISTRY_URL` / `OXIDE_VERSION` env pair — this replaces the static `TEE_ENCLAVE_HTTP_URL` value in their staging SSM that points at the dev enclave's IP) and releases.
2. Soak with both enclaves alive. Watch the dev enclave's request volume decay to ~zero (tee-proxy logs on the dev host via SSM).
3. Only then tear down the dev Sepolia infra: `deploy/deploy teardown --env dev --version <v> …` per live version. The Sepolia contracts stay (staging serves them); only dev's AWS-side resources go.

## 5 — Repurpose dev to anvil, retire mitch

dev becomes the anvil-based env the migration harness drives (what `mitch` does until this lands):

1. `infra/bootstrap/envs/dev.tfvars`: set `l1_chain_id = "31337"`; re-apply the bootstrap. Note the apply also renames the deployer-key secret slot to `oxide/dev/portal-deployer-key` (replacing the old `oxide/dev/bridge-deployer-key` slot) — copy the secret value to the new name in the same window, or re-seed it.
2. Re-seed `/oxide/dev/l1/*` against a harness anvil via the shared-l1 local mode: `ENV_NAME=dev L1_RPC=<anvil-url> infra/scripts/shared-l1.sh --no-verify --force` (the stale Sepolia handles must be overwritten). Repoint the `oxide/dev/l1-rpc-url` secret at the harness anvil.
3. Run the migration harness end-to-end with `ENV_NAME=dev` (`migration/run.sh`) to prove the env works.
4. Retire mitch: tear down its live versions first (`deploy/deploy teardown --env mitch --version <v> …`), then `terraform destroy -var-file=envs/mitch.tfvars` against state key `oxide-infra/mitch/terraform.tfstate` (mitch's tfvars is destroy-only — the destroy removes exactly what its state holds, all `-mitch`-suffixed resources, nothing dev-owned), then delete `envs/mitch.tfvars`, the `mitch` GitHub Environment, and drop `'mitch'` from `DeployEnv` / `SUPPORTED_ENVS` (`yarn-project/scripts/src/lib/{state,aws_env}.ts`) and the `ENV_NAME` default in `migration/lib.sh`.

## Shared-account safety rules

- Never `terraform import` the GitHub OIDC provider (or anything else obsidion's terraform owns) into oxide state — co-ownership means an oxide destroy could take down obsidion CI auth. The bootstrap reads it via a data source and has no resource to import into.
- Review every `terraform destroy` in 469938015483 against obsidion's resources before confirming. All oxide resources are oxide-prefixed and us-east-1.
- Account-level settings (EBS default encryption, the S3 account public-access block) stay obsidion's: oxide-infra has no resources for them, so an oxide apply can never flip them.
