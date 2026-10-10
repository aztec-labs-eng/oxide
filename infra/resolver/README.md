# Resolver AWS infrastructure

The two independent Terraform roots implement the dev stack. `foundation` reads
the environment's [shared network](../root/NETWORK.md) from SSM and owns
everything that needs only the environment and the operator ID: unit security
groups, isolated data services, the RDS proxy, secret containers, logs, IAM
roles, the API shell, certificates, WAF, CloudFront, the watcher's index volume,
and the temporary database bootstrap host. `runtime` reads only foundation
state and owns what needs the image, contracts and channel: the gateway
Lambda, the API routes, the watcher host and their alarms. Neither root
reads TEE state. Both roots belong to one resolver operator unit (`rop-*`).
`resolver-provision.yml` ensures and bootstraps the foundation and builds the
image while the name units deploy; the names workflow's operator stage then
applies the runtime. The environment root owns one
`oxide-resolver-<environment>` ECR repository shared by every operator ID. Apply
that root before a resolver foundation.

An operator keeps its foundation, database and watcher when it moves to a new
name-core revision or a new bridge: the runtime apply reconfigures the watcher
and gateway, and the operator entry is repointed. The watcher stores each
resolution's Portal, so SIPAs resolved before a bridge switch are still swept.
The names workflow's `operator-runtime` stage updates a deployed operator's
image and runtime under the same ID: it rebuilds the image, reads the
bootstrapped foundation, checks the watcher account is still funded, applies
runtime and restarts the watcher. It does not bootstrap, apply the foundation,
fund the watcher account or touch the entry.

## State and inputs

Use a versioned, encrypted S3 bucket with access limited to the resolver infrastructure operators. Both roots use S3 lockfiles and separate keys: `resolver/<environment>/<operator_id>/foundation/terraform.tfstate` and `resolver/<environment>/<operator_id>/runtime/terraform.tfstate`. Copy `backend.hcl.example` to the ignored `infra/resolver/backend.hcl` and set the real bucket and region. Pass each root's key separately at `terraform init`. The disposable Valkey AUTH token and CloudFront origin credential are in Terraform state. Restrict state versions and saved plan files accordingly.

The names workflow generates temporary `.tfvars.json` files from the
selected environment and verified receipts. Foundation takes the region, distinct public and origin DNS names, the DNS
zone and SNS topic; its database and cache sizing, API limits and alarm
thresholds have Terraform defaults. Runtime takes the SNS topic, sanctions-list
URL, and a reviewed watcher scan floor. The workflow derives the state bucket, exact ECR digest, contract and
channel addresses, and Portal underlying token. Gateway, watcher, and
alarm settings have Terraform defaults. Review those defaults and the exact
plan before applying; Terraform checks the digest shape and some ranges, but
operators must still verify the chain, deployed code, RPC reachability,
token set, and that the image manifest is `linux/amd64`.

## Runtime image build sequence

1. Run `YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deployer`, `corepack yarn deploy:build`, and `corepack yarn deploy setup_l1_dependencies` from the repository root. This installs the pinned Foundry dependencies.
2. Run `deployer/bash/resolver/prepare-resolver-image.sh`. It compiles the production L1 contracts and generates their ABI modules with `deployer generate_l1_abis`, then installs the Yarn workspace, builds Broadcaster, OxideToken, and three refund circuits, generates their bindings, and checks the pinned resolver circuit. It does not compile L1 test fixtures. The L1 package's release build excludes the test-only entry point.
3. From the repository root, run `docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load -f yarn-project/resolver-service/Dockerfile -t oxide-resolver:local .`. The Dockerfile builds the TypeScript dependency chain and includes the native prover, Noir witness solver, CRS, RDS trust bundle, and Lambda Web Adapter. A local amd64 image build succeeded with production-only generated L1 ABIs; its L1 package import also loaded successfully without mock modules.
4. Run the pinned proof smoke test on a native amd64 host and record the proof and verifier pin hashes. The host ARM proof passed, but the amd64 container proof could not be validated under ARM emulation (`SIGILL`); this release gate remains open.
5. After the environment root creates the ECR repository and foundation reads it, push one amd64 image manifest, record its immutable digest, and use that digest as runtime Terraform's `image_digest`. The deployment build always runs, but commit provenance stays in its immutable ECR tag and receipt rather than the image config, so identical runtime bytes reuse a digest and leave the gateway and watcher unchanged. Lambda does not support a multi-architecture image index.

Initialize each root with `terraform init -reconfigure -backend-config=../backend.hcl -backend-config="key=resolver/<environment>/<operator_id>/<root>/terraform.tfstate" -input=false`, replacing `<root>` with `foundation` or `runtime`. Use a separate Terraform data directory for each ID when deployments may run concurrently. Then run `terraform fmt -check` and `terraform validate`. A real `terraform plan -var-file=<private inputs> -out=<restricted plan file>` also needs AWS credentials, the S3 state bucket, and operator-supplied values. The runtime plan needs a completed matching foundation state, a pushed image digest, and the seeded application DB credential. The names workflow takes a required operator ID, derives both backend keys, and passes the ID and environment to each root. Local calls to the resolver scripts require `OPERATOR_ID` and `TARGET_ENVIRONMENT`. No apply is part of this workspace handoff.

## Secret contract and bootstrap

Foundation creates the unit secret containers declared in [`env.json`](env.json) and references the environment's shared L1 RPC and Aztec API-key secrets. The public Aztec node and SDN URLs are read from SSM by the watcher at startup. The bootstrap stage runs `seed_aws_params --unit <operator-id> --kind operator --secrets-only` after creating containers. The seeder generates `db-app` as one JSON credential and the funded L2 account secret and salt as one JSON secret. Terraform writes `valkey-url`; `configure_resolver_db_url` derives the proxy URL after the foundation bootstrap. The watcher always sends the shared Aztec API key to the node. Never place secret values in tfvars, plans, user data, or ordinary outputs.

The `bootstrap` stage creates the private SSM host, seeds the unit credentials, runs the initial application role and five-table schema migration, verifies the schema, then applies `bootstrap_enabled=false` to retire the host and its direct DB ingress. The database master credential never becomes the gateway or watcher DB URL. The foundation creates RDS Proxy, and the provision stage seeds the proxy URL outside Terraform state after the bootstrap. The app owns the resolver schema and can run later idempotent migrations on startup.

## Runtime gate

The watcher volume has `prevent_destroy`; the instance is replaceable, and the same volume must be detached from the stopped old host before the new singleton starts. User data installs Node.js 24, mounts the volume and installs the systemd service, but leaves it disabled. On each start the service reads the nonsecret `/oxide-resolver-<environment>-<operator_id>/watcher-release` SSM parameter, pulls the released image digest and writes the watcher environment, so an image or environment change updates the parameter and restarts the service rather than replacing the host. When the host is replaced, Terraform stops it before detaching the index volume. The watcher scan floor is the block the bridge's Portal was deployed in, taken from the bridge receipt, and is used only when the database has no cursor. Start the service through SSM only after the funded L2 account, Broadcaster, OperationExecutor, token set, and floor have been reviewed. The host runs `oxide-resolver-probe.mjs` with `/usr/bin/node-24` every minute. It publishes `WatcherHealthy`, `WatcherAgeSeconds`, and `WatcherScanLagBlocks`, and the alarms treat missing age/lag points as failures.

The API default endpoint is disabled. The origin custom domain requires the CloudFront-only credential through its Lambda authorizer; all application routes use that authorizer. CloudFront disables caching, forwards `CloudFront-Viewer-Address`, and attaches the WAF. Before public use, verify external `/health`, direct-origin rejection, client-IP rate buckets, a complete proof, and a funded deposit/watch/broadcast cycle. The on-chain `NameRegistry.resolver` update is a separate owner transaction after these checks.
