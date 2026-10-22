# Changing a deployment

Most changes start in git: a seed value or some code. Merge the change to
`main`, then rerun Deploy Oxide with the same tag. Units that did not change
are reused. Units that did change get a new record, and the deployment gets a
new record that points at them.

A change that touches a value fixed for the life of an ID needs a new ID
instead. The [deployment model](deployment-model.md#links) lists those values.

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
| Enclave code | - | Fleet, deployment | Approve the enclave |
| Fixed bridge value | Bridge, fleet, deployment | Name-core, operator | Approve the enclave, smoke test |
| New L2 | Bridge, fleet, channel, deployment | - | A relayer for the L2 |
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

A new withdrawal executor, subsidy or proof submitter build.

```yaml
new record: [bridge, deployment]
unchanged: [fleet, channel, accounts, name-core, operator]
```

Rerun Deploy Oxide with the same tag. The bridge stage deploys the new
contract and keeps the Portal. A plan that would replace the Portal or any of
its fixed contracts is refused; that change needs a new bridge.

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

## Enclave code

```yaml
new record: [fleet, deployment]
new build: enclave                 # a new host release; its PCR0 needs approval
unchanged: everything else
```

## Fixed bridge value

For example a higher deposit limit in the bridge seed. The bridge, its fleet,
its enclave build and its deployment are tied to the bridge's ID, so they all
get new IDs. Name-core and the operator follow the new bridge; the channel,
accounts and relayer stay as they are.

```yaml
new ID:
  brg-dai001: brg-dai002           # new seed file with the new value
  flt-dai001: flt-dai002
  dep-dai001: dep-dai002
  enclave: a new build             # needs approval on the new Portal
new record: [nc-zkmon, rop-zkmon]  # they follow the new bridge
unchanged: [chn-dai001, acc-zkmon, rly-dai]   # the relayer picks up the new Portal
refused: moving flt-dai001 or dep-dai001 onto brg-dai002
```

```sh
gh workflow run deploy-oxide.yml --ref main \
  -f environment=<environment> -f deployment_type=oxide-app \
  -f unit_tag=dai002 \
  -f channel_id=chn-dai001 \
  -f accounts_id=acc-zkmon -f name_core_id=nc-zkmon -f operator_id=rop-zkmon \
  -f publication=manifest -f version_bump=patch
```

`dep-dai001` stays in `releases.json`; `current.json` moves to `dep-dai002`.

## New L2

A bridge's L2 and a channel's L2 are fixed, so a new L2 needs a new bridge,
fleet, channel and deployment.

```yaml
new ID: [bridge, fleet, channel, deployment]
also:
  - a bridge seed with the new rollupVersion
  - the wallet team's ClaimFPC class ID for the L2's Aztec version
  - an Aztec node for the L2, if the default node serves another one
  - a relayer for the L2
```

```sh
export BRIDGE_CLAIM_FPC_CLASS_ID=<class-id>
export L2_AZTEC_NODE_URL=<url>                 # only if the default node serves another L2
corepack yarn deploy seed_aws_params <environment> --l2 <rollup-version> --vars-only
```

Accounts point at one name-core at a time. To keep an existing app's names
where they are, deploy the new L2 as `oxide-bridge`, or give its app its own
accounts.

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
