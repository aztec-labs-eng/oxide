# Changing a deployment

Most changes start in git: a seed value or some code. Merge the change to `main`, then rerun Deploy Oxide with the same tag. Units that did not change are reused. Units that did change get a new record, and the deployment gets a new record that points at them.

A change that touches a value fixed for the life of an ID needs a new ID instead. The [deployment model](deployment-model.md#links) lists those values.

```text
new record    same ID, a new revision of the unit
new ID        a fixed value changed: deploy a new unit under a new tag
unchanged     reused as it is
```

## At a glance

| Change | New ID | New record | Also |
| --- | --- | --- | --- |
| Relayer code, pin or policy | - | Relayer | - |
| Resolver code | - | Operator, deployment | Smoke test |
| Bridge pricing policy | - | None; values change on chain | - |
| Bridge periphery contract | - | Bridge, deployment | Smoke test |
| Name-core fees or contracts | - | Name-core, operator, deployment | Smoke test |
| Deposit policy | - | Name-core, operator, deployment | Smoke test |
| Registrar or router code | - | Fleet, deployment | - |
| New underlying token, or a fixed bridge value | Bridge, deployment | Name-core, operator | Smoke test |
| Enclave code, Portal code or token code | Bridge factory, every bridge, fleet, deployments | Name-core, operator | Approve the PCR0, smoke test |
| New L2 | Bridge factory, every bridge, fleet, channel, deployments | - | Approve the PCR0, a relayer for the L2 |
| Add a channel or the names | The units it adds | Deployment | - |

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
  "pricing": { … }      // withdrawal, refund and prover subsidies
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

## Name-core fees or contracts

```jsonc
// environments/deployments/seeds/<environment>/name-cores/nc-zkmon.json
"deployment": {
  "depositFee": "…",        // any fee change redeploys that contract
  …
}
```

```yaml
new record: [name-core, operator, deployment]   # the operator pins name-core exactly
unchanged: [bridge, fleet, channel, accounts]
```

Rerun Deploy Oxide with the same tag. Name-core deploys the changed contract
and points the registry at it.

A change to a deposit address contract (its code, or `depositFee`,
`registrationDepositFee` or `metadataUpdateFee`) also moves the deposit factory
to a new generation. Deposit addresses from the old factory stop being
recognised.

## Deposit policy

```jsonc
// environments/deployments/seeds/<environment>/bridges/brg-dai001.json
"policies": {
  "deposits": { … }     // the deposit subsidy, set on name-core's contract
}
```

```yaml
new record: [name-core, operator, deployment]
unchanged: [bridge, fleet, channel, accounts]
```

Rerun Deploy Oxide with the same tag.

## Registrar or router code

```yaml
new record: [fleet, deployment]
unchanged: everything else
```

Rerun Deploy Oxide with the same tag. Every run rebuilds both images. An
unchanged build reuses its image, so only a real change rolls out.

## New underlying token, or a fixed bridge value

A bridge is one Portal from its bridge factory. A new underlying token, or a new value in the bridge seed's `deployment` or `token` section, such as a higher deposit limit, needs a new bridge. When the code did not change, the new bridge uses the existing bridge factory, and the fleet of that factory serves it too.

```yaml
new ID:
  brg-dai001: brg-dai002           # new seed file; same "bridgeFactory": "bfc-v1"
  dep-dai001: dep-dai002
new record: [nc-zkmon, rop-zkmon]  # they follow the new bridge
unchanged: [bfc-v1, flt-dai001, chn-dai001, acc-zkmon, rly-dai]   # the relayer picks up the new Portal
refused: moving dep-dai001 onto brg-dai002
```

```sh
gh workflow run deploy-oxide.yml --ref main \
  -f environment=<environment> -f deployment_type=oxide-app \
  -f unit_tag=dai002 \
  -f fleet_id=flt-dai001 -f channel_id=chn-dai001 \
  -f accounts_id=acc-zkmon -f name_core_id=nc-zkmon -f operator_id=rop-zkmon \
  -f publication=manifest -f version_bump=patch
```

`dep-dai001` stays in `releases.json`; `current.json` moves to `dep-dai002`.

A bridge factory deploys one Portal for each underlying token and set of caps (`txAmountCap`, `rate`, `globalLimit`). The Portal address does not depend on the other seed values. Thus, under one bridge factory:

- A new bridge for an underlying token that already has a Portal must use other caps. With the same caps it gets the existing Portal, and a Portal is listed under one deployment only.
- When the factory deployed a Portal with another L2 token (other token metadata) for the same underlying token and caps, the bridge deploy fails. Use other caps or a new bridge factory.

## Enclave code, Portal code or token code

A bridge factory's TeeRegistry accepts one PCR0 for its full life. Its PortalFactory deploys one Portal code, and every L2 token address commits to its Portal and its TeeRegistry. Thus a change to the enclave code, the Portal code or the L2 token code needs a new bridge factory, and every bridge on it is new. A fleet is linked to one bridge factory, so the fleet is new too.

```yaml
new ID:
  bfc-v1: bfc-v2                   # new seed file; its hostRelease is the new enclave build
  brg-dai001: brg-dai002           # new seed file; "bridgeFactory": "bfc-v2"
  flt-dai001: flt-dai002
  dep-dai001: dep-dai002
new build: enclave                 # a new host release; a person approves its PCR0 on the bridge factory deploy
new record: [nc-zkmon, rop-zkmon]  # they follow the new bridge
unchanged: [chn-dai001, acc-zkmon, rly-dai]
refused: moving flt-dai001 or dep-dai001 onto bfc-v2
```

1. Build the new enclave. Run `tee-release.yml` and read the host release ID (`enc-…`) in its summary.
2. Write `environments/deployments/seeds/<environment>/bridge-factories/bfc-v2.json` with that `hostRelease`, and a bridge seed for each bridge with `"bridgeFactory": "bfc-v2"`. Merge them to `main`.
3. Run Deploy Oxide with a new tag for each bridge. The first run deploys `bfc-v2` and waits for the PCR0 approval. The other runs reuse it.

Users move their funds from the old bridges to the new ones. The old bridge factory, its bridges and its fleet stay live until you remove them from the manifests.

A rebuild that does not change the enclave code keeps the same PCR0. A fleet runs such a host release without a new bridge factory.

## New L2

A bridge factory's L2 and a channel's L2 are fixed, so a new L2 needs a new bridge factory, bridges, fleet, channel and deployment.

```yaml
new ID: [bridge factory, bridge, fleet, channel, deployment]
also:
  - a bridge factory seed and bridge seeds with the new rollupVersion
  - an Aztec node for the L2, if the default node serves another one
  - a relayer for the L2
```

```sh
aws ssm put-parameter --type String \
  --name <ssmRoot>/<environment>/deploy/l2/<rollup-version>/L2_AZTEC_NODE_URL \
  --value <url>
```

Accounts point at one name-core at a time. To keep an existing app's names where they are, deploy the new L2 as `oxide-bridge`, or give its app its own accounts.

## Add a channel or the names

A deployment can grow but never shrink. Rerun with the same tag and the larger
shape:

```yaml
oxide-bridge → oxide-bridge + channel:   channel=true          # then listed for relayers
oxide-bridge → oxide-app:                deployment_type=oxide-app
```

```yaml
new record: [deployment]
new ID: the units it adds (channel, accounts, name-core, operator)
```

## Next

- [Parameters and secrets](reference/parameters-and-secrets.md): every setting
  and secret a deployment uses.

## Related

- [Deployment model](deployment-model.md): fixed values and links.
- [Runbook: deploy Oxide](runbook-deploy-oxide.md): the run every change ends
  with.
- [Deployment setup](deployment-setup.md): seed files and their fields.
