# Deployment setup

Do this once for each new deployment, in an environment that is already set
up. You choose a tag, write the seed files, merge them to `main`, and check the
environment is ready for a run.

## 1. Choose the deployment type

```yaml
oxide-bridge:          # a Portal and its enclaves; no names
  seeds: [bridge]
oxide-app:             # a bridge plus the name system
  seeds: [bridge, name-core]
```

## 2. Choose a tag

The tag names every unit in the deployment. It is 1 to 15 characters: lowercase
letters, digits and inner hyphens.

```text
<tag> = dai001

brg-dai001    bridge
flt-dai001    fleet
chn-dai001    channel
acc-dai001    accounts            oxide-app only
nc-dai001     name-core           oxide-app only
rop-dai001    resolver operator   oxide-app only
dep-dai001    deployment
```

Any ID can be overridden when you dispatch the run, for example to reuse the
environment's existing accounts. List the IDs already in use:

```sh
export TARGET_ENVIRONMENT=<environment>
source deployer/bash/shared/load_deploy_env.sh RELEASE_BUCKET

aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/bridge/"
aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/entry/"
```

## 3. Write the bridge seed

Copy the example to the bridge's ID:

```sh
cd environments/deployments/seeds/<environment>/bridges
cp example.json brg-<tag>.json         # or sky-example.json for a Sky bridge
```

Then review every value. Amounts are in the underlying token's base units.

```jsonc
{
  // Fixed for the life of the bridge ID. Changing any of these needs a new bridge.
  "deployment": {
    "underlyingAddress": "0x…",            // the L1 token the Portal holds
    "underlyingCodeHash": "0x…",
    "rollupVersion": "<rollup-version>",   // the L2; the environment's Aztec Registry must know it
    "rate": "…",                           // deposit capacity refilled per second
    "globalLimit": "…",                    // maximum deposit capacity
    "fpcFundingCut": "…",                  // taken from each withdrawal to fund fees on L2
    "withdrawalSubsidyEnabled": true,
    "withdrawalPriceFeedAddress": "0x…",   // ETH/USD feed for the subsidies
    "withdrawalPriceFeedCodeHash": "0x…"
    // "withdrawalExecutor": { … }         Sky bridges only; fill every PENDING_ value
    // "teeAttestation": { … }             optional: reuse deployed CertManager and NitroValidator
  },

  // Can change later under the same bridge ID; the next run applies them.
  "policies": {
    "deposits": { … },                     // deposit subsidy, used by name-core
    "pricing": { … }                       // withdrawal, refund and prover subsidies
  },

  // Used once, when the L2 token is first deployed.
  "token": {
    "name": "…",
    "symbol": "…",
    "decimals": 18
  }
}
```

## 4. Write the name-core seed (oxide-app only)

```sh
cd environments/deployments/seeds/<environment>/name-cores
cp example.json nc-<tag>.json
```

```jsonc
{
  "deployment": {
    "depositFee": "…",               // taken by a deposit address on each deposit
    "registrationMin": "…",          // the least a name registration must deposit
    "registrationFee": "…",          // charged for a name registration
    "registrationDepositFee": "…",   // taken by a registration deposit address
    "metadataUpdateFee": "…"         // taken by a metadata-update deposit address
  }
}
// Amounts are in the bridge token's base units.
// Changing a fee later redeploys that contract under the same name-core ID.
```

Accounts and the resolver operator need no seed. Their owner is the
environment's name owner.

## 5. Merge to main

```text
environments/deployments/seeds/<environment>/bridges/brg-<tag>.json
environments/deployments/seeds/<environment>/name-cores/nc-<tag>.json    oxide-app only
```

Open a pull request with the seeds and merge it. Runs only deploy from the
refs in the profile's `ciAllowedRefs`, which default to `main`.

## 6. Check before the first run

Check the Aztec node serves the bridge's L2:

```sh
export TARGET_ENVIRONMENT=<environment>
source deployer/bash/shared/load_deploy_env.sh AZTEC_NODE_API_KEY
corepack yarn deploy select_l2 --rollup-version <rollup-version>
# fails if the node serves another rollup version or chain
```

Check the environment keys hold enough ETH:

```sh
source deployer/bash/shared/load_deploy_env.sh \
  L1_RPC_URL L1_DEPLOYERS PORTAL_OWNER BRIDGE_MAX_SPEND_WEI NAME_MAX_SPEND_WEI

cast balance "$L1_DEPLOYERS" --ether --rpc-url "$L1_RPC_URL"   # at least the spend caps below
cast to-unit "$BRIDGE_MAX_SPEND_WEI" ether
cast to-unit "$NAME_MAX_SPEND_WEI" ether
cast balance "$PORTAL_OWNER" --ether --rpc-url "$L1_RPC_URL"   # owner calls and enclave approval
cast balance <operations-funder-address> --ether --rpc-url "$L1_RPC_URL"
```

For an app, the name owner (the Portal owner unless set separately) pays the
smoke test in the underlying token:

```sh
cast balance <name-owner-address> --erc20 <underlying-address> --rpc-url "$L1_RPC_URL"
# at least registrationMin + registrationFee + registrationDepositFee,
# plus 1 token once a relayer serves the Portal
```

The operations funder tops up the fleet's and resolver's keys during the run;
see [Environment setup](environment-setup.md#6-fund-the-environment-keys) for
how much.

## Next

- [Runbook: deploy Oxide](runbook-deploy-oxide.md): run the deployment.

## Related

- [Environment setup](environment-setup.md): the keys and settings this
  deployment uses.
- [Deployment model](deployment-model.md): what each unit is and what stays
  fixed.
- [Changing a deployment](changing-a-deployment.md): what a later seed change
  does.
