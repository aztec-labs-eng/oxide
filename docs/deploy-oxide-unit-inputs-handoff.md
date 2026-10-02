# CI unit inputs and funding gate: next-session handoff

**Status (2026-10-02): design only.** Do not treat this document as an implemented
workflow or as authorization to seed credentials, fund accounts, change GitHub
environments, apply Terraform, or dispatch a deployment. The setup baseline on
`main` is `632194af` (`Set up Oxide PoC and coordinated CI`). The next session
should implement and review this design before the first coordinated `001` run.

## Why this is needed

`deploy-oxide.yml` derives `brg-001`, `chn-001`, `flt-001`, `rly-001`, `ns-001`,
and `dep-001` from `unit_number=001`, but its preflight flows directly into the
unit jobs. It neither calls `infra/root/scripts/seed_env.mjs` nor pauses for
funding review. `docs/deploy-oxide-ci.md` currently lists funding and watcher
setup as external prerequisites.

The root reads `oxide.dev.zk.money` from `infra/root/env.json`; it exposes a
manifest URL and `parent_zone_id`, but no explicit environment-domain output.
`RESOLVER_PUBLIC_DOMAIN`, `RESOLVER_ORIGIN_DOMAIN`, and
`RESOLVER_WATCHER_SCAN_FLOOR_BLOCK` are currently manually supplied SSM inputs.
The resolver's `RESOLVER_ZONE_ID` is also manually supplied despite the root's
`parent_zone_id` output.

`infra/root/scripts/deploy_env.mjs` resolves *every* requested name from the
unit path, then the environment path, then any named default. That includes
unit identity secrets. In dev, environment-wide resolver circuit key, watcher
account, and DB credential parameters exist, so a new name stack can silently
inherit them. The fleet and relayer identities have no environment-wide values
in the current dev account, but their catalog entries still permit the same
fallback. The current `seed_env.mjs --stack <id>` can create unit identities
manually; the coordinator does not invoke it.

Observed in dev on 2026-10-02: `ns-008` uses
`ns-008.oxide.dev.zk.money` and `origin-ns-008.oxide.dev.zk.money`.
Neither corresponding `ns-001` hostname had a Route 53 record. No `flt-001`,
`rly-001`, or `ns-001` deployment-input SSM parameters existed. Recheck live
state before implementation or a run.

## Proposed input contract

| Input | Proposed source and rule |
| --- | --- |
| Resolver base domain | Add a dedicated `environment_domain` root output from `local.env.domain`; export it to SSM as a root output. Do not parse `manifest_base_url`. |
| DNS zone ID | Export existing root `parent_zone_id` as `RESOLVER_ZONE_ID`, replacing the manual catalog input. |
| Name stack public hostname | Derive `<namestack_id>.<environment_domain>`, e.g. `ns-001.oxide.dev.zk.money`. |
| Name stack API origin hostname | Derive `origin-<namestack_id>.<environment_domain>`, e.g. `origin-ns-001.oxide.dev.zk.money`. |
| Hostname persistence | Write the derived names as immutable unit-scoped SSM Strings for the existing loader, or change the loader to derive them directly. Choose one source of truth; on reruns, reject any stored value that disagrees. Keep the rehearsed `ns-008` values compatible. |
| Watcher scan floor | For a fresh name stack with no issued SIPAs or cursor, propose a Sepolia finalized block from the configured L1 RPC, record block number and hash, and require review before storing the unit-scoped floor. Reuse the stored floor on reruns. Never inherit an environment-wide floor. |

The watcher saves the floor as the initial cursor and scans from **floor + 1**.
Choosing it too high can omit relevant transfer events; choosing it lower
adds historical RPC work. Changing the SSM value later does not rewind an
existing database cursor or restore a lost SQLite transfer index. A resumed
stack with ambiguous prior state must fail for explicit recovery review rather
than pick a new floor. See `yarn-project/resolver-service/src/sipa_watcher.ts`,
`yarn-project/watcher-lib/src/reorg_cursor.ts`, and `infra/resolver/README.md`.

## Identity scope

Add an explicit scope/fallback rule to the catalog and enforce it in the
loader. For new unit IDs, the following must resolve only from that unit's
SSM path; a missing value fails before infrastructure or contract work. Keep
existing environment-wide parameters for older manual runs until migration is
reviewed, but do not let new coordinator runs inherit them.

| Unit | Required unit-scoped identity | Reason |
| --- | --- | --- |
| `flt-001` | `REGISTRAR_L1_PRIVATE_KEY`; `REGISTRAR_AZTEC_OPERATOR_SECRET` and `REGISTRAR_AZTEC_OPERATOR_SALT` as one account | Separate signing, nonce, and funding lifecycle for each live fleet. |
| `rly-001` | `RELAYER_L1_PRIVATE_KEY` | Separate submission signer, nonce, and balance for each relayer. |
| `ns-001` | `RESOLVER_L2_ACCOUNT_SECRET` and `RESOLVER_L2_ACCOUNT_SALT` as one watcher account; `RESOLVER_PRIVATE_KEY`; `RESOLVER_DB_APP` | Separate funded watcher, operator circuit key, and database credential for each name stack. |

RPC URLs, node API credentials, and other shared settings can retain their
environment-wide defaults. The current L1 deployer and Portal owner are
environment identities; `NAME_STACK_OWNER` and its keystore deliberately
default to the Portal owner. Keep their use serialized/guarded as the current
coordinator does. A signing secret and its salt are one logical entry and
must never be partially regenerated or automatically rotated.

## Proposed coordinator graph

1. After `preflight`, prepare only the units required by the selected
   deployment type: fleet for every type, relayer for `oxide-relayed` and
   `oxide-full`, name stack for `oxide-full`. Create missing identities once,
   derive the name-stack domains, and propose or reuse the scan floor.
2. Emit a **public-only** artifact and job summary: unit IDs, SSM paths,
   derived hostnames, floor number/hash, public funding addresses, observed
   balances, and which entries were created or reused. Do not expose private
   keys, keystores, salts, database passwords, or RPC credentials. On reruns,
   derive addresses from existing secrets so the same report remains useful.
3. Add a protected `<environment>-funding-review` GitHub environment. For dev,
   propose `randyquaye` as required reviewer, matching the entry-review gate.
   The review should pause after preparation and before jobs that consume
   newly funded identities. Keep core/channel and independent image builds
   parallel where their own shared-deployer preflight allows it.
4. After approval, obtain fresh AWS credentials and verify balances against
   reviewed minimums before `fleet_seed_registrar`, `relayer_deploy`/activation,
   and `name_provision`. Make the gate fail closed if reviewer protection or
   its enablement variable is absent. Include preparation, review, and funding
   results in the final coordinator report.

No minimum funding amounts for all these accounts were established in the
rehearsal evidence. Do not invent a zero or arbitrary threshold and call the
check complete. Decide and document thresholds for L1 deployer, registrar L1,
registrar Aztec operator, relayer L1, and watcher L2 before an automated
"funded" result is trusted. Until then, the review may display balances and
require explicit human confirmation, with this limitation visible in the
report.

## Implementation cautions and verification

- `seed_env.mjs` currently defaults `AWS_PROFILE` to the local SSO profile.
  Make it work with the OIDC credentials used by GitHub Actions. Install the
  pinned Aztec dependencies and Foundry `cast` before invoking its generators.
- Preserve idempotence: do not rotate an existing identity during retry. A
  paired SSM write can fail halfway; detect that condition and fail with a
  repair path rather than silently making a new account.
- Confirm the L1 RPC chain ID and the exact finalized block/hash before
  proposing a floor. Never choose a fresh floor when existing SIPAs, a cursor,
  or transfer-index history might predate it.
- Verify domain derivation for `ns-001` and the existing `ns-008` path; test
  scope rules so per-unit identities cannot fall back to the environment.
- Validate the workflow with `actionlint`, Terraform with `fmt`/`validate` and
  a reviewed plan, and the new seeding/funding logic with focused tests. The
  first live coordinator run still needs runner, OIDC, and gate verification.

This handoff records a design, not a decision to apply or publish it. The
existing `dev-entry-review` gate remains a separate review before entry
publication.
