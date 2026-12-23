# Deployment setup

Do this once for each new deployment, in an environment that is already set up. You choose a tag and the bridge keys, choose or write a bridge factory seed, write the bridge seeds, merge them to `main`, and check the environment is ready for a run.

## 1. Choose a tag and the bridge keys

The tag names every unit in the deployment, except the bridge factory. It is 1 to 15 characters: lowercase letters, digits and inner hyphens. Each bridge has a key of 1 to 12 lowercase letters or digits, such as `dai`.

```text
<tag> = v5

brg-<key>-v5      the bridge of each key, for example brg-dai-v5 and brg-susds-v5
flt-v5            fleet
dep-v5            deployment
```

Override the bridge of a key in the input `bridges`, for example `susds=brg-susds-v4` to keep an existing sUSDS bridge. Use the keys of the earlier runs for the bridges that stay: the root keeps the state of a bridge under its key.

Any ID can be overridden when you dispatch the run, for example to reuse the fleet of the bridge factory. List the IDs already in use:

```sh
export TARGET_ENVIRONMENT=<environment>
source deployer/bash/shared/load_deploy_env.sh RELEASE_BUCKET

aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/bridge-factory/"
aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/bridge/"
aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/entry/"
```

## 2. Choose the bridge factory

A bridge factory holds the contracts that every bridge of one enclave image, one Portal code and one L2 shares. Use the environment's current bridge factory when the enclave, the Portal code, the token code and the L2 did not change. Otherwise write a new one; see [Changing a deployment](changing-a-deployment.md#enclave-code-portal-code-or-token-code).

A new bridge factory takes the host release that the Deploy Oxide run builds: its TeeRegistry accepts the PCR0 of that enclave build. The seed does not name it. Write the seed:

```sh
cd environments/deployments/seeds/<environment>/bridge-factories
$EDITOR bfc-<name>.json
```

```jsonc
{
  // Every value is fixed for the life of the bridge factory ID.
  "deployment": {
    "rollupVersion": "<rollup-version>"    // the L2; the environment's Aztec Registry must know it
    // "teeAttestation": { … }             optional: reuse deployed CertManager and NitroValidator
  }
  // Optional: the L2 contracts for verified deposits. Each list only grows: an entry is fixed at its index.
  // "verification": {
  //   "providers": [{                     one credentials contract and one evaluator for each provider
  //     "service": { "domain": "<wallet hostname>", "devMode": false },
  //     "policies": [{
  //       "salt": "1",                    another salt for each policy of the provider
  //       "requirements": {
  //         "minimumAge": 0,              0 for no check, at most 99
  //         "sanctions": "strict",        "none", "normal" or "strict"
  //         "faceMatch": "strict",        "none", "regular" or "strict"; enforceUniqueness and "aadhaar" need "strict"
  //         "methods": ["chip"],          "chip", "aadhaar"; empty for each document that its issuer signed
  //                                       "aadhaar" allows no country list
  //         "includedCountries": [], "excludedCountries": ["…"]   ISO alpha-3 codes in ascending order
  //       },
  //       "duration": "…",                in seconds
  //       "enforceUniqueness": true       one account per passport, for good
  //     }]
  //   }],
  //   "tiers": [{ "provider": 0, "policy": 0 }]   the tiers of the DepositAuth contract
  // }
}
```

The owner of the PortalFactory is the environment's Portal owner (`PORTAL_OWNER`). Only that key can deploy a Portal through the factory.

With `verification`, the run deploys one ZkPassportCredentials contract and one ZkPassportPolicyEvaluator contract for each provider, and one DepositAuth contract for the bridge factory, and each Portal of the factory names that DepositAuth. The run needs the L2 deployer secret, as for an L2 token. Only a test environment sets `devMode`. A seed without `verification` cannot get it later, and a seed with it cannot remove it. See [Verified deposits](deployment-model.md#verified-deposits).

## 3. Write the bridge seeds

Write one bridge seed for each key:

```sh
cd environments/deployments/seeds/<environment>/bridges
$EDITOR brg-<key>-<tag>.json
```

Then review every value. Amounts are in the underlying token's base units.

```jsonc
{
  // Fixed for the life of the bridge ID. Changing any of these needs a new bridge.
  "deployment": {
    "underlyingAddress": "0x…",            // the L1 token the Portal holds
    "underlyingCodeHash": "0x…",
    "rollupVersion": "<rollup-version>",   // must equal the bridge factory's
    "txAmountCap": "…",                    // largest amount of one deposit or withdrawal; also the token's max note amount
    "rate": "…",                           // deposit capacity refilled per second
    "globalLimit": "…"                     // maximum deposit capacity
    // "depositAuth": "none"               optional: the Portal names no DepositAuth
  },

  // Optional, not in the bridge identity: for each tier ID of the DepositAuth, the largest amount of one authorized
  // deposit at the Portal. Only a bridge whose Portal names the DepositAuth of its bridge factory can have it. The run
  // sets each limit once.
  // "verification": { "depositLimits": { "0": "…" } },

  // Fixed for the life of the bridge ID: the L2 token address commits to these values.
  "token": {
    "name": "…",
    "symbol": "…",
    "decimals": 18
  }
}
```

A seed from before the split also has the gadget fields of the bridge in `deployment` (`withdrawalSubsidyEnabled`, `withdrawalPriceFeedAddress`, `withdrawalPriceFeedCodeHash`, `withdrawalFee`), and an older seed also has a `policies` section. Oxide does not read them. A bridge seed has no `claimFpc` section: zk.money keeps the ClaimFPC of each bridge in its own seeds, and the deployer refuses a seed that has the section. Do not remove the gadget fields from `deployment`: the published seed must stay the same, because its hash is fixed for the bridge.

The bridge factory deploys one Portal for each underlying token, set of caps (`txAmountCap`, `rate`, `globalLimit`) and DepositAuth. Two bridges with the same underlying token on one factory must have different caps. When the factory has `verification` and one of the bridges uses its DepositAuth, the other bridge can set `"depositAuth": "none"` in place of other caps.

## 4. Merge to main

```text
environments/deployments/seeds/<environment>/bridge-factories/bfc-<name>.json   a new bridge factory only
environments/deployments/seeds/<environment>/bridges/brg-<key>-<tag>.json       one for each key
```

Open a pull request with the seeds and merge it. Runs only deploy from the refs in the profile's `ciAllowedRefs`, which default to `main`.

## 5. Check before the first run

Check the Aztec node serves the bridge's L2:

```sh
export TARGET_ENVIRONMENT=<environment>
source deployer/bash/shared/load_deploy_env.sh AZTEC_NODE_API_KEY
corepack yarn deploy select_l2 --rollup-version <rollup-version>
# fails if the node serves another rollup version or chain
```

Check the environment keys hold enough ETH:

```sh
source deployer/bash/shared/load_deploy_env.sh L1_RPC_URL L1_DEPLOYERS PORTAL_OWNER DEPLOYMENT_MAX_SPEND_WEI

cast balance "$L1_DEPLOYERS" --ether --rpc-url "$L1_RPC_URL"   # at least the spend cap below
cast to-unit "$DEPLOYMENT_MAX_SPEND_WEI" ether
cast balance "$PORTAL_OWNER" --ether --rpc-url "$L1_RPC_URL"   # Portal deployments and owner calls
cast balance <operations-funder-address> --ether --rpc-url "$L1_RPC_URL"
```

The operations funder tops up the fleet's keys during the run; see [Environment setup](environment-setup.md#6-fund-the-environment-keys) for how much.

## Next

- [Runbook: deploy Oxide](runbook-deploy-oxide.md): run the deployment.

## Related

- [Environment setup](environment-setup.md): the keys and settings this
  deployment uses.
- [Deployment model](deployment-model.md): what each unit is and what stays
  fixed.
- [Changing a deployment](changing-a-deployment.md): what a later seed change
  does.
