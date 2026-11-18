# Changing a deployment

Most changes start in git: a seed value or some code. Merge the change to `main`, then rerun Deploy Oxide with the same tag. Units that did not change are reused. Units that did change get a new record, and the deployment gets a new record that points at them.

A change that touches a value fixed for the life of an ID needs a new ID instead. The [deployment model](deployment-model.md#links) lists those values.

```text
new record    same ID, a new revision of the unit
new ID        a fixed value changed: deploy a new unit under a new tag
unchanged     reused as it is
```

When a deployment gets a new record, the published manifest keeps the addresses and values that the change replaced, in the deployment's `revisions`. The [deployment model](deployment-model.md) describes them.

## At a glance

| Change | New ID | New record | Also |
| --- | --- | --- | --- |
| Relayer code, pin or policy | - | Relayer | - |
| Resolver code | - | Operator, deployment | Smoke test |
| Bridge pricing policy | - | None; values change on chain | - |
| Bridge periphery contract | - | Bridge, deployment | Smoke test |
| ClaimFPC of a bridge | - | Bridge, deployment. An app: also forwarding table, name-core, operator | Deploy the ClaimFPC, smoke test |
| Name-core fees or contracts | - | Name-core, operator, deployment | Smoke test. A new deposit SIPA, Resolver or resolver verifier: ENS cutover |
| A new SIPA type for a row | - | Name-core, operator, deployment | Smoke test |
| Fees of a listed SIPA type | Forwarding table | Name-core, operator, deployment | New deposit addresses, smoke test, ENS cutover |
| Deposit policy | - | Name-core, operator, deployment | Smoke test |
| Registrar or router code | - | Fleet, deployment | - |
| A new token | The token's bridge | Name-core, operator, deployment | Smoke test |
| A fixed bridge value of a token | The token's bridge, forwarding table, deployment | Name-core, operator | New deposit addresses, smoke test, ENS cutover |
| Enclave code, Portal code or token code | Bridge factory, every bridge, fleet, forwarding table, deployment | Name-core, operator | Approve the PCR0, new deposit addresses, smoke test, ENS cutover |
| Forwarding-table code | Forwarding table | Name-core, operator, deployment | New deposit addresses, smoke test, ENS cutover |
| New L2 | Bridge factory, every bridge, fleet, channel, forwarding table, deployment | Name-core, operator | Approve the PCR0, a relayer for the L2, ENS cutover |
| Add a channel to a bridge | Channel | Deployment | - |
| Feature contract or variable | - | Feature, deployment | - |
| OperationExecutor code of a migration feature | - | Feature, deployment | Move the subsidy funds, users prove again |
| Add a feature to a deployment | Feature | Deployment | - |

ENS cutover: the change deploys a new Resolver, because the Resolver pins the deposit SIPA factory, and that factory pins its SIPA code and the forwarding table. ENS resolution fails from the operator job until you move the ENS record. Do [step 7 of the runbook](runbook-deploy-oxide.md#7-move-the-ens-record-when-the-resolver-moves) immediately after the run.

## Relayer code, pin or policy

```yaml
new record: [relayer]
unchanged: everything else
```

Rerun the relayer with the same ID. A new pin must be on the same L2; a
relayer on another L2 needs a new ID.

```sh
gh workflow run relayer-deploy.yml --ref main \
  -f environment=<environment> -f relayer_id=rly-dai \
  -f major_version=<major> -f portal=<portal-address>
```

## Resolver code

```yaml
new record: [operator, deployment]
unchanged: [bridge, fleet, channel, accounts, name-core]
```

Rerun Deploy Oxide with the same tag. The run rebuilds the resolver image,
applies the operator's runtime and recomposes the deployment. An image whose
bytes did not change publishes the same image record, so the operator keeps
its revision and nothing restarts.

To update only the running operator, run the `operator-runtime` stage of
Deploy name units. It does not touch the deployment record, so rerun Deploy
Oxide later to record it.

## Bridge pricing policy

```jsonc
// environments/deployments/seeds/<environment>/bridges/brg-dai001.json
"policies": {
  "pricing": { … }      // plain withdrawal, stablecoin withdrawal, refund and prover subsidies
}
```

```yaml
new record: none
unchanged: everything
```

Rerun Deploy Oxide with the same tag. The bridge stage sends the owner calls
that set the new values on chain.

## Bridge periphery contract

A new withdrawal executor, subsidy, FPC funder or proof submitter build.

```yaml
new record: [bridge, deployment]
unchanged: [fleet, channel, accounts, name-core, operator]
```

Rerun Deploy Oxide with the same tag. The bridge stage deploys the new contract and keeps the Portal. A plan that would replace the Portal or any contract that the Portal binds is refused; that change needs a new bridge, or a new bridge factory for new Portal code.

## ClaimFPC of a bridge

A new ClaimFPC class, salt or password for the FPC funder of a bridge.

```jsonc
// environments/deployments/seeds/<environment>/bridges/brg-<tag>.json
"claimFpc": {
  "classId": "0x…",
  "salt": "0x…",        // a new salt gives a new ClaimFPC address
  "passwordHash": "0x…"
}
```

```yaml
new record: [bridge, deployment]
new record for an app: [name-core, forwarding table, operator]
unchanged: [fleet, channel, accounts]
```

Rerun Deploy Oxide with the same tag. The bridge stage deploys a new FPC funder for the new ClaimFPC address, and a new withdrawal executor that pays it. The Portal stays. In an app, the forwarding table follows the new bridge revision and, for the beneficiary row, sets its beneficiary to the new funder. Name-core adds the new funder of the fee token's bridge as a registration beneficiary. The earlier funder stays a registration beneficiary, and it keeps the tokens that it holds.

Give the address from `derive_claim_fpc_address` to the wallet team, so that they deploy the ClaimFPC there.

## Name-core fees or contracts

```jsonc
// environments/deployments/seeds/<environment>/name-cores/nc-zkmon.json
"deployment": {
  "registrationFee": "…",   // a change redeploys the registration controller
  …
}
```

```yaml
new record: [name-core, operator, deployment]   # the operator follows name-core exactly
unchanged: [bridges, fleet, channel, accounts, forwarding table]
```

Rerun Deploy Oxide with the same tag. Name-core deploys the changed contract and points the registry at it, then adds the fee token's FPC funder on the new contracts.

A change to a SIPA implementation is a new factory of its SIPA type, so the new deposit addresses of that type change. The new factory pins the same table, and name-core adds it to the rows of the table with the seed's fees. The earlier factory stays on the rows, so its SIPAs still sweep. A new deposit factory is also a new Resolver, as are new Resolver code and a new resolver verifier: do the ENS cutover after the run. A new registration factory joins the whitelist of the same controller, and the earlier one stays on it; see [Registration factory whitelist](deployment-model.md#registration-factory-whitelist).

To remove a registration factory from the whitelist, add it to `droppedRegistrationFactories` in the name-core seed and rerun. Do this only when none of its SIPAs is pending.

## A new SIPA type for a row

```jsonc
// environments/deployments/seeds/<environment>/name-cores/nc-zkmon.json
"sweepFees": { "registration": { "susds": { "sweepTip": "…", "beneficiaryFee": "0" } } }
```

```yaml
new record: [name-core, operator, deployment]
unchanged: [bridges, fleet, channel, accounts, forwarding table]
```

Rerun Deploy Oxide with the same tag. Name-core adds its factory of each new SIPA type to the row on the table. The table address and the deposit addresses stay.

The beneficiary of the table is the FPC funder of the beneficiary row's bridge, and it follows that bridge. The beneficiary row is fixed for the forwarding-table ID: another beneficiary row needs a new table, as for [the fees of a listed SIPA type](#forwarding-table-code).

## Deposit policy

```jsonc
// environments/deployments/seeds/<environment>/bridges/brg-dai-zkmon.json
"policies": {
  "deposits": { … }     // the deposit subsidy of the bridge's row, set on name-core's contract
}
```

```yaml
new record: [name-core, operator, deployment]
unchanged: [bridges, fleet, channel, accounts, forwarding table]
```

Rerun Deploy Oxide with the same tag.

## Registrar or router code

```yaml
new record: [fleet, deployment]
unchanged: everything else
```

Rerun Deploy Oxide with the same tag. Every run rebuilds both images. An
unchanged build reuses its image, so only a real change rolls out.

## A new token

Add the fees of the new row to `sweepFees` in the name-core seed, and a bridge seed for it. The new bridge uses the existing bridge factory, and the fleet of that factory serves it too.

```yaml
new ID: [brg-usdc-zkmon]                 # new seed file; the run gives it bfc-v1
new record: [nc-zkmon, rop-zkmon, dep-zkmon]   # name-core writes the row on the table and adds the row's subsidy
unchanged: [bfc-v1, flt-zkmon, chn-zkmon, acc-zkmon, ftb-zkmon, the other bridges]
```

Rerun Deploy Oxide with the same tag. The table address and every deposit address stay: an existing SIPA accepts the new token from its next sweep.

The operator's resolver adds the new token to its deposit tokens and indexes its transfers from its scan cursor on. A deposit of the new token into a SIPA before the row exists cannot be swept, and the resolver does not see it.

## A fixed bridge value of a token

A bridge is one Portal from its bridge factory. A new value in a bridge seed's `deployment` or `token` section, such as a higher deposit limit, needs a new bridge for that row. A bridge cannot leave a deployment, so this is a new deployment too.

```yaml
new ID:
  brg-dai-zkmon: brg-dai-zkmon2        # new seed file; the run gives it bfc-v1
  ftb-zkmon: ftb-zkmon2                # a copy of the table seed; a listed row cannot move
  dep-zkmon: dep-zkmon2
new record: [nc-zkmon, rop-zkmon]      # name-core deploys new factories pinned to the new table, its rows and the new subsidy
unchanged: [bfc-v1, flt-zkmon, chn-zkmon, acc-zkmon, the other bridges]
refused: moving dep-zkmon onto brg-dai-zkmon2
```

```sh
gh workflow run deploy-oxide.yml --ref main \
  -f environment=<environment> -f deployment_type=oxide-app \
  -f unit_tag=zkmon2 -f bridge_ids=dai=brg-dai-zkmon2,susds=brg-susds-zkmon \
  -f fleet_id=flt-zkmon -f channel_id=chn-zkmon -f accounts_id=acc-zkmon -f name_core_id=nc-zkmon \
  -f forwarding_table_id=ftb-zkmon2 -f operator_id=rop-zkmon \
  -f publication=manifest -f version_bump=patch
```

Users get new deposit addresses. A SIPA of the old factories still sweeps through the old table to the old Portal at any time. Keep the old bridge live for as long as users can still send funds to old deposit addresses. `dep-zkmon` stays in `releases.json` for withdrawals and refunds on the old Portal; `current.json` moves to `dep-zkmon2`.

A bridge factory deploys one Portal for each underlying token and set of caps (`txAmountCap`, `rate`, `globalLimit`). The Portal address does not depend on the other seed values. Thus, under one bridge factory:

- A new bridge for an underlying token that already has a Portal must use other caps. With the same caps it gets the existing Portal.
- When the factory deployed a Portal with another L2 token (other token metadata) for the same underlying token and caps, the bridge deploy fails. Use other caps or a new bridge factory.

## Enclave code, Portal code or token code

A bridge factory's TeeRegistry accepts one PCR0 for its full life. Its PortalFactory deploys one Portal code, and every L2 token address commits to its Portal and its TeeRegistry. Thus a change to the enclave code, the Portal code or the L2 token code needs a new bridge factory, and every bridge on it is new. A fleet is linked to one bridge factory, so the fleet is new too.

```yaml
new ID:
  bfc-v1: bfc-v2                       # new seed file; it takes the enclave build of its first run
  brg-dai-v5: brg-dai-v6               # one new seed file for each row; the run gives it bfc-v2
  brg-susds-v5: brg-susds-v6
  flt-v5: flt-v6
  ftb-v5: ftb-v6                       # a copy of the table seed; a listed row cannot move
  dep-v5: dep-v6
new feature ID:
  fea-mig-dai-v6                       # one migration feature seed for each old Portal
  fea-mig-susds-v6
new build: enclave                     # a new host release; the new TeeRegistry accepts its PCR0
new record: [nc-v5, rop-v5]            # name-core deploys new factories pinned to the new table, its rows and the new subsidies
unchanged: [chn-v5, acc-v5, rly-dai]
refused: moving flt-v5 or dep-v5 onto bfc-v2
```

1. Write `environments/deployments/seeds/<environment>/bridge-factories/bfc-v2.json`, a bridge seed for each row, and the seed of the new forwarding table. Merge them to `main` with the new enclave code.
2. For each old Portal, write a migration feature seed `environments/deployments/seeds/<environment>/features/fea-mig-<row>-<tag>.json` from `environments/deployments/seeds/dev/features/migration-example.json`. Bind the row of the same token as `destination`, for example `"destination": "dai"`, and set the old Portal, the payout token, the price feed, the subsidy config, and the code hash of the channel's executor (`operationExecutorCodeHash`). Get the hash from `executor.codeHash` in the channel record. If the channel does not exist yet, get it from the built `OperationExecutor`. The contract has no constructor and no immutables, so its code hash is the keccak256 of its built runtime code:

   ```sh
   corepack yarn deploy build_l1_operation_executor_contract
   cast keccak "$(jq -r .deployedBytecode.object dist/l1_operation_executor/artifacts/OperationExecutor.sol/OperationExecutor.json)"
   ```

   See [Features](deployment-model.md#features). Merge the seeds with the others.
3. Run Deploy Oxide with the new tag, and the existing name-core, accounts, operator and channel. The run builds the new enclave, deploys `bfc-v2` with its PCR0, deploys the bridges one at a time, and deploys the new table. Name-core then deploys new SIPA factories pinned to the new table and writes a row for each new bridge. Select the migration features with `features`, for example `migdai=fea-mig-dai-v6,migsusds=fea-mig-susds-v6`. The feature stage runs after the bridges. It deploys each migration executor, and sets the config of the subsidy that the executor created. Compose stops if the code hash of a feature is not the code hash of the channel's executor.
4. Send payout tokens to each migration subsidy, `features.<feature ID>.contracts.migrationExecutorSubsidy` in the deployment manifest. The deployer does not fund the subsidies. The feature step prints a warning in its log and in the run summary when a subsidy holds no payout token. The owner can take the tokens back with `defund(token)`. Do not send tokens to a migration executor: it holds no tokens between calls, and it has no function that takes tokens back.

Users get new deposit addresses, and new deposits go to the new Portals. Users move the funds they hold on L2 from the old bridges to the new ones: a withdrawal or a refund of an old Portal that names its migration executor deposits the funds into the new Portal. A SIPA of the old factories still sweeps through the old table to the old Portals at any time. The old bridge factory, its bridges and its fleet stay live until you remove them from the manifests. Keep them for as long as users can still send funds to old deposit addresses.

A rebuild that does not change the enclave code keeps the same PCR0. A fleet runs such a host release without a new bridge factory.

## Forwarding-table code

Every SIPA factory pins its table, and the table's code fixes its address. New table code is a new forwarding-table ID, and so new SIPA factories. The deployment keeps its ID, because its Portals stay. The same applies to a new fee for a listed SIPA factory, and to another beneficiary row.

```yaml
new ID: [ftb-zkmon2]
new record: [nc-zkmon, rop-zkmon, dep-zkmon]   # name-core deploys new factories pinned to the new table and its rows; the operator entry points at the table
unchanged: [bridges, fleet, channel, accounts]
```

Rerun Deploy Oxide with the same tag and `-f forwarding_table_id=ftb-zkmon2`. Every user gets new deposit addresses under the same deployment label. The SIPAs of the old factories still sweep through the old table, at the old fees. The registration controller keeps the old registration factory on its whitelist.

## New L2

A bridge factory's L2, a channel's L2 and a forwarding table's L2 are fixed, so a new L2 needs a new bridge factory, bridges, fleet, channel, forwarding table and deployment.

```yaml
new ID: [bridge factory, every bridge, fleet, channel, forwarding table, deployment]
new record: [name-core, operator]      # name-core deploys factories pinned to the new table and the subsidies of the new bridges
unchanged: [accounts]
also:
  - a bridge factory seed, bridge seeds and a forwarding-table seed with the new rollupVersion
  - an Aztec node for the L2, if the default node serves another one
  - a relayer for the L2
```

```sh
aws ssm put-parameter --type String \
  --name <ssmRoot>/<environment>/deploy/l2/<rollup-version>/L2_AZTEC_NODE_URL \
  --value <url>
```

The name contracts serve any L2. A user's record names one L2, and the operator serves the L2 of its table: users who stay on the old L2 stop resolving until they move to the new one. The SIPAs of the earlier factories still sweep through the earlier table.

## Add a channel to a bridge

A deployment can grow but never shrink. Rerun with the same tag and a channel:

```yaml
oxide-bridge → oxide-bridge + channel:   channel=true          # then listed for relayers
```

```yaml
new record: [deployment]
new ID: [channel]
```

An app is a deployment of its own: a bridge deployment does not become an app.

## Feature contract or variable

A new build of a feature contract, or a new value of a variable in its seed.

```yaml
new record: [feature, deployment]
unchanged: everything else
```

Rerun Deploy Oxide with the same tag and the same `features`, or use the route in [Add a feature to a deployment](#add-a-feature-to-a-deployment) that does not rebuild the other units. The feature deploys the changed contracts and keeps the others. A migration subsidy setting changes no contract: the deployer configuration script sends the new values. Another Etherplan project, another L2 or another bridge for a role needs a new feature ID.

## OperationExecutor code of a migration feature

A migration subsidy pays only the OperationExecutor code hash that it got at deployment, and it cannot accept another hash. New OperationExecutor code gives the channel's executor a new code hash. Compose then stops, because the hash of the migration feature is not the hash of the channel's executor.

```yaml
new record: [fea-mig-dai-v6, fea-mig-susds-v6, deployment]   # a new executor and subsidy under the same feature ID
unchanged: everything else
```

1. In each migration feature seed, set `operationExecutorCodeHash` to the new hash: `executor.codeHash` in the new channel record, or the keccak256 of the built runtime code of `OperationExecutor` (see [Enclave code, Portal code or token code](#enclave-code-portal-code-or-token-code)). Merge the seeds.
2. Deploy each migration feature again, with Deploy Oxide or with the route in [Add a feature to a deployment](#add-a-feature-to-a-deployment). The hash is a constructor input, so the deploy makes a new `MigrationExecutor` and a new `MigrationSubsidy` at new addresses. The deployment entry and the manifest point at the new executor.
3. Move the funds of each old subsidy: the owner calls `defund(token)` on the old subsidy, then transfers the tokens to the new subsidy, `features.<feature ID>.contracts.migrationExecutorSubsidy` in the new manifest.

A withdrawal or a refund that names the old executor still deposits into the new Portal, but the old subsidy does not pay the relayer for it. Users whose proofs name the old executor prove again with the new executor.

## Add a feature to a deployment

```yaml
new record: [deployment]
new ID: [feature]
```

The feature must bind only bridges of the deployment. Write the feature seed and merge it to `main`. Then use one of these two routes.

### Deploy only the feature

This route deploys the feature and composes a new entry from the units that the deployment has now. It does not rebuild the enclave, the images or the bridges. Use it on a live deployment, for example when the enclave code on `main` changed after the deployment: a Deploy Oxide run then stops, because its enclave build has another PCR0 than the bridge factory.

1. Run **Deploy feature contracts** (`feature-deploy.yml`) with `environment`, `feature_id`, for example `fea-mig-dai-v6`, and `bridges`, the bridge of each key that the seed binds, or nothing for a seed that binds no bridge. Do this once for each feature. The run prints the feature reference in its summary. A feature that has a revision keeps its bridges when `bridges` is empty.

   ```sh
   gh workflow run feature-deploy.yml --ref main -f environment=<environment> -f feature_id=fea-mig-dai-v6 \
     -f bridges=dai=brg-dai-v6
   ```

2. Run **Compose deployment entry** (`deployment-compose.yml`) with `mode=plan`, the same `environment`, `deployment_id` and `deployment_type`, and the references of the units that the current entry `requires`: `bridge_reference` or `bridge_references`, `fleet_reference`, `channel_reference`, and for an app `accounts_reference`, `name_core_reference`, `forwarding_table_reference` and `operator_reference`. Set `feature_references` to a JSON object of feature ID to feature reference. Include the features that the entry lists now, because a deployment cannot drop a feature.
3. Read the entry in the run summary. The run artifact `deployment-compose-plan-<run ID>` has the plan digest `entry-plan.sha256` and, for an app, `smoke.json`. Then run the same workflow again with `mode=publish`, the same inputs, `expected_plan_sha256` set to the plan digest, and `smoke_evidence` set to the content of `smoke.json` when the plan gives it.
4. Run **Publish deployment manifest** (`deployment-manifest-publish.yml`) with `environment`, `deployment_id`, `major_version` and `version_bump`.

### Rerun Deploy Oxide

Rerun Deploy Oxide with the same tag and the feature. This route also deploys the other units again and reuses the units that did not change.

```yaml
features: sky                              # fea-sky-<tag>; or sky=fea-sky-v4 to name the ID
```

## Next

- [Parameters and secrets](reference/parameters-and-secrets.md): every setting
  and secret a deployment uses.

## Related

- [Deployment model](deployment-model.md): fixed values and links.
- [Runbook: deploy Oxide](runbook-deploy-oxide.md): the run every change ends
  with.
- [Deployment setup](deployment-setup.md): seed files and their fields.
