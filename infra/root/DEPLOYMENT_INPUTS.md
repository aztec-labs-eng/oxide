# Deployment input ownership

The four `infra/{root,relayer,resolver,tee}/env.json` files use schema v2:
`vars` are SSM Strings and `secrets` are Secrets Manager values. An owned entry
declares its scope and producer; a `ref` entry points to one existing value.
Terraform-owned and derived entries are declared but skipped by the manual
seeder. No secret value is stored in either manifest or SSM.

| Owner | SSM vars | Secrets Manager values |
| --- | --- | --- |
| Environment root | Public node endpoint, deployment policy inputs (including the relayer's dev-only `RELAYER_ALLOW_UNPROFITABLE` and the name owner override), and root Terraform outputs | Shared L1 RPC and verification RPC URLs, API credential, deployer identities, Portal owner keystore, optional name owner keystore, and claim FPC password |
| Relayer ID | Optional accepted payout-token and excluded-Portal lists; the public releases URL and pinned Portal are derived from deployment inputs | Its funded L1 signer |
| Resolver operator ID | No separately seeded vars | Resolver circuit key, watcher account, and DB app credential |
| Fleet ID | No separately seeded vars | Registrar L1 signer and Aztec operator account |

Relayer, resolver, and registrar manifests reference shared `L1_RPC_URL`,
`AZTEC_NODE_URL`, and `AZTEC_NODE_API_KEY` directly. They create no runtime
copies. An Aztec node serves one rollup version, so a bridge on another L2 needs
its own node: set `/oxide/<environment>/deploy/l2/<rollup version>/L2_AZTEC_NODE_URL`
as an SSM String. Every unit of that L2 then uses it; without it, they use
`AZTEC_NODE_URL`. Workflows pick the value with `select_l2`, which checks that the
node serves the expected rollup version. The relayer workflow takes a major
version and pinned Portal, reads the public `v<major>/<environment>/releases.json`,
and selects the node for that Portal's rollup version. Policy lists are unit
SSM inputs `RELAYER_PAYOUT_TOKENS` and `RELAYER_EXCLUDE_PORTALS`; the pinned
Portal is carried in the deployed receipt and host release parameter, not SSM.
A unit-scoped credential requires `UNIT_ID` and has no environment
fallback. The name owner (`NAME_OWNER`) and its keystore, shared by an
environment's accounts, name-core and resolver operator, default to the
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
# Apply the resolver operator foundation, then:
corepack yarn deploy seed_aws_params dev --unit rop-v1 --kind operator --secrets-only
```

The relayer and fleet workflows seed unit identities after creating their
containers. The resolver operator bootstrap stage seeds its unit credentials before
database migration. Fund generated signing accounts before starting services
that use them. `--rotate NAME` is explicit and replaces the entire logical
entry, including both fields of a paired identity.

Environment account, Region, zone, domain, and chain facts live in
`environments/profiles/<environment>.json`. Bridge seed and policy live
in `environments/deployments/seeds/<environment>/bridges/<bridge-id>.json`; name-core fees live in
`environments/deployments/seeds/<environment>/name-cores/<name-core-id>.json`. Receipts provide
deployed contract identities. These checked-in or derived facts are not
independently seeded just because a runtime ultimately uses them.
