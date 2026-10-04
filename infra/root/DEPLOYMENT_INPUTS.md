# Deployment input ownership

The four `infra/{root,relayer,resolver,tee}/env.json` files use schema v2:
`vars` are SSM Strings and `secrets` are Secrets Manager values. An owned entry
declares its scope and producer; a `ref` entry points to one existing value.
Terraform-owned and derived entries are declared but skipped by the manual
seeder. No secret value is stored in either manifest or SSM.

| Owner | SSM vars | Secrets Manager values |
| --- | --- | --- |
| Environment root | Public node endpoint, deployment policy inputs, and root Terraform outputs | Shared L1 RPC and verification RPC URLs, API credential, deployer identities, Portal owner keystore, and claim FPC password hash |
| Relayer ID | Optional API-key, profitability, and manifest switches | Its funded L1 signer |
| Name-stack ID | Owner override, public/origin domains, watcher scan floor | Resolver circuit key, watcher account, DB app credential, and optional owner keystore |
| Fleet ID | No separately seeded vars | Registrar L1 signer and Aztec operator account |

Relayer, resolver, and registrar manifests reference shared `L1_RPC_URL`,
`AZTEC_NODE_URL`, and `AZTEC_NODE_API_KEY` directly. They create no runtime
copies. A unit-scoped credential requires `UNIT_ID` and has no environment
fallback. The name-stack owner and keystore have explicit defaults to the
environment's Portal owner entries. Paired keystore and Aztec account fields
are stored as one JSON secret version and exposed under their existing
environment variable names by the deployment loader.

Root Terraform writes its eight public deployment outputs to SSM and creates
the shared secret containers. Unit foundation or services Terraform creates
each unit's secret containers. The seeder writes values only after the
corresponding containers exist:

For local profile credentials, export `AWS_PROFILE=zkmoney-dev` before running
these commands. CI provides credentials in the environment instead.

```sh
# Supply required inputs such as AZTEC_NODE_URL and L1_VERIFICATION_RPC_URL first.
corepack yarn deploy seed_aws_params dev
corepack yarn deploy seed_aws_params dev --unit ns-v1 --kind name-stack --vars-only
# Apply the name-stack foundation, then:
corepack yarn deploy seed_aws_params dev --unit ns-v1 --kind name-stack --secrets-only
```

The relayer and fleet workflows seed unit identities after creating their
containers. The name-stack bootstrap stage seeds its unit credentials before
database migration. Fund generated signing accounts before starting services
that use them. `--rotate NAME` is explicit and replaces the entire logical
entry, including both fields of a paired identity.

Environment account, Region, zone, domain, and chain facts live in
`environments/profiles/<environment>.json`. Bridge seed and policy live
in `environments/deployments/seeds/<environment>/bridges/<bridge-id>.json`; name-stack owners and fees live in
`environments/deployments/seeds/<environment>/namestacks/<name-stack-id>.json`. Receipts provide
deployed contract identities. These checked-in or derived facts are not
independently seeded just because a runtime ultimately uses them.
