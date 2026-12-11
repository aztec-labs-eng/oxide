# Changing a deployment

Most changes start in git: a seed value or some code. Merge the change to `main`, then rerun Deploy Oxide with the same tag and the same bridge keys. Units that did not change are reused. Units that did change get a new record, and the deployment gets a new record that points at them.

By default, the contract root uses the environment workspace even when the public deployment ID changes. With `splitDeploymentWorkspaces: true` in the environment profile, it uses `<environment>__<deployment ID>`. Only `global-dev` enables the setting. Use fresh, separate unit IDs for split deployments and keep the setting and IDs unchanged for retries. Changing the setting selects another state key. It does not move or delete either state. See [Deployment model](deployment-model.md) for scope selection and transition limits. Retained units keep their creation evidence. New unit IDs can replace stable module roles.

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
| Bridge periphery contract | - | Bridge, deployment | - |
| Registrar or router code | - | Fleet, deployment | - |
| A new token | The token's bridge | Deployment | - |
| A provider, a policy or a tier | - | Bridge factory | The L2 deployer secret |
| A first deposit limit for a tier at a Portal | - | Bridge, deployment | The L2 deployer secret |
| A fixed bridge value of a token | The token's bridge, deployment | - | - |
| Enclave code, Portal code or token code | Bridge factory, every bridge, fleet, deployment | - | A migration of the funds on the old Portals |
| New L2 | Bridge factory, every bridge, fleet, deployment | - | An Aztec node for the L2 |

## Bridge periphery contract

A new FirstProverProofSubmitter build.

```yaml
new record: [bridge, deployment]
unchanged: [fleet]
```

Rerun Deploy Oxide with the same tag. The root deploys the new contract and keeps the Portal. A plan that would replace the Portal or any contract that the Portal binds is refused; that change needs a new bridge, or a new bridge factory for new Portal code.

## Registrar or router code

```yaml
new record: [fleet, deployment]
unchanged: everything else
```

Rerun Deploy Oxide with the same tag. Every run rebuilds both images. An
unchanged build reuses its image, so only a real change rolls out.

## A new token

Add a bridge seed for the token, and add its key to `bridges`. The new bridge uses the existing bridge factory, and the fleet of that factory serves it too.

```yaml
new ID: [brg-usdc-v5]                    # new seed file; the run gives it bfc-v1
new record: [dep-v5]                     # the bridge joins the deployment under its key
unchanged: [bfc-v1, flt-v5, the other bridges]
```

Rerun Deploy Oxide with the same tag and `bridges=dai,susds,usdc`.

## A provider, a policy or a tier

The `verification` section of a bridge factory seed has append-only lists: `providers`, the `policies` of each provider, and `tiers`. To add one, append it at the end of its list. A new tier can use a new policy or a new provider. Do not change or remove an entry: a provider, a policy and a tier are fixed at their index, and the run refuses a seed that changes the recorded lists.

The bridge factory keeps its ID, its PortalFactory and its Portals, and the run publishes a new revision of the bridge factory record. The run sends only the entries that the L2 does not hold, one entry for each transaction. If a run stops, rerun it: the next run reads the L2 and sends only the remaining entries. When the L2 holds an entry that it has not checkpointed, the run sends nothing; run it again later. Each entry has the ID that the seed gives it, and the L2 contracts refuse an entry whose ID is taken. Thus a transaction of the stopped run that is still pending cannot add the same entry a second time. The run needs the L2 deployer secret, as for an L2 token. To let a bridge use a new tier, give it a limit for that tier: see [The deposit limit of a bridge](#the-deposit-limit-of-a-bridge).

## The deposit limit of a bridge

When the bridge factory has `verification`, each Portal of the factory names its DepositAuth, unless the bridge seed sets `"depositAuth": "none"`. To let a bridge whose Portal names the DepositAuth take authorized deposits, add a top-level `verification` section with `depositLimits` to its seed: a limit for each tier ID that the bridge accepts. A bridge that sets `"depositAuth": "none"` cannot have a limit. The limits are not in the bridge identity, so the bridge keeps its Portal and its ID, and the run publishes a new revision of the bridge record. The run sets the limits in the DepositAuth, so it needs the L2 deployer secret, as for an L2 token.

Each limit is set once for a tier and a Portal. A later seed can add a limit for another tier. The run refuses a seed whose limit differs from the limit on the L2, also a seed that removes it. A new limit for a tier that has one needs a new Portal: see [A fixed bridge value of a token](#a-fixed-bridge-value-of-a-token). A bridge factory without `verification` has no DepositAuth, so its Portals take no authorized deposit; verified deposits then need a new bridge factory.

## A fixed bridge value of a token

A bridge is one Portal from its bridge factory. A new value in a bridge seed's `deployment` or `token` section, such as a higher `globalLimit`, needs a new bridge for that key. A bridge cannot leave a deployment, so this is a new deployment too.

```yaml
new ID:
  brg-dai-v5: brg-dai-v6               # new seed file; the run gives it bfc-v1
  dep-v5: dep-v6
unchanged: [bfc-v1, flt-v5, the other bridges]
refused: moving dep-v5 onto brg-dai-v6
```

```sh
gh workflow run deploy-oxide.yml --ref main \
  -f environment=<environment> -f unit_tag=v6 -f bridge_factory_id=bfc-v1 \
  -f bridges=dai,susds=brg-susds-v5 -f fleet_id=flt-v5 \
  -f publication=manifest -f version_bump=patch
```

`dep-v5` stays in `bridges/releases.json` for withdrawals and refunds on the old Portal; `current.json` moves to `dep-v6`.

A bridge factory deploys one Portal for each underlying token, set of caps (`txAmountCap`, `rate`, `globalLimit`) and DepositAuth: the DepositAuth of the bridge factory, or none when the factory has no `verification` or the seed sets `"depositAuth": "none"`. The Portal address does not depend on the other seed values. Thus, under one bridge factory:

- A new bridge for an underlying token that already has a Portal must use other caps. When the factory has `verification`, the other DepositAuth choice also gives another Portal. With the same caps and DepositAuth it gets the existing Portal, and the deposit limit of that Portal.
- When the factory deployed a Portal with another L2 token (other token metadata) for the same underlying token, caps and DepositAuth, the bridge deploy fails. Use other caps or a new bridge factory.

## Enclave code, Portal code or token code

A bridge factory's TeeRegistry accepts one PCR0 for its full life. Its PortalFactory deploys one Portal code, and every L2 token address commits to its Portal and its TeeRegistry. Thus a change to the enclave code, the Portal code or the L2 token code needs a new bridge factory, and every bridge on it is new. A fleet is linked to one bridge factory, so the fleet is new too.

```yaml
new ID:
  bfc-v1: bfc-v2                       # new seed file; it takes the enclave build of its first run
  brg-dai-v5: brg-dai-v6               # one new seed file for each key; the run gives it bfc-v2
  brg-susds-v5: brg-susds-v6
  flt-v5: flt-v6
  dep-v5: dep-v6
new build: enclave                     # a new host release; the new TeeRegistry accepts its PCR0
refused: moving flt-v5 or dep-v5 onto bfc-v2
```

1. Write `environments/deployments/seeds/<environment>/bridge-factories/bfc-v2.json` and a bridge seed for each key. Merge them to `main` with the new enclave code.
2. Run Deploy Oxide with the new tag. The run builds the new enclave, deploys `bfc-v2` with its PCR0, and deploys the new bridges.

New deposits go to the new Portals. The old bridge factory, its bridges and its fleet stay live, and their deployment stays listed for withdrawals and refunds. The contracts that move the funds of users from the old Portals to the new ones, such as migration executors, belong to zk.money.

A rebuild that does not change the enclave code keeps the same PCR0. A fleet runs such a host release without a new bridge factory.

## New L2

A bridge factory's L2 is fixed, so a new L2 needs a new bridge factory, bridges, fleet and deployment.

```yaml
new ID: [bridge factory, every bridge, fleet, deployment]
also:
  - a bridge factory seed and bridge seeds with the new rollupVersion
  - an Aztec node for the L2, if the default node serves another one
```

```sh
aws ssm put-parameter --type String \
  --name <ssmRoot>/<environment>/deploy/l2/<rollup-version>/L2_AZTEC_NODE_URL \
  --value <url>
```

## Next

- [Parameters and secrets](reference/parameters-and-secrets.md): every setting
  and secret a deployment uses.

## Related

- [Deployment model](deployment-model.md): fixed values and links.
- [Runbook: deploy Oxide](runbook-deploy-oxide.md): the run every change ends
  with.
- [Deployment setup](deployment-setup.md): seed files and their fields.
