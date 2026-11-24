# Deployment setup

Do this once for each new deployment, in an environment that is already set up. You choose a tag, choose or write a bridge factory seed, write the other seed files, merge them to `main`, and check the environment is ready for a run.

## 1. Choose the deployment type

```yaml
oxide-bridge:          # a Portal and its enclaves; no names
  seeds: [bridge factory, bridge]
oxide-app:             # one bridge for each token, plus the name system
  seeds: [bridge factory, one bridge for each token, forwarding table, name-core]
```

## 2. Choose a tag

The tag names every unit in the deployment, except the bridge factory. It is 1 to 15 characters: lowercase letters, digits and inner hyphens.

```text
<tag> = v5

brg-v5            bridge                   oxide-bridge only
brg-<row>-v5      the bridge of each row   oxide-app only, for example brg-dai-v5 and brg-susds-v5
flt-v5            fleet
chn-v5            channel
acc-v5            accounts                 oxide-app only
nc-v5             name-core                oxide-app only; its seed lists the rows and their fees
ftb-v5            forwarding table         oxide-app only; its seed names the beneficiary row
rop-v5            resolver operator        oxide-app only
fea-<key>-v5      a feature                optional; selected with features, for example fea-sky-v5
fea-mig-<row>-v5  a migration feature      optional; one for each old Portal, for example fea-mig-dai-v5
dep-v5            deployment
```

An app's rows come from the sweep fees of its name-core seed. Override the bridge of a row with `bridge_ids`, for example `bridge_ids=susds=brg-susds-v4` to keep an existing sUSDS bridge.

Any ID can be overridden when you dispatch the run, for example to reuse the environment's existing accounts, or the fleet of the bridge factory. List the IDs already in use:

```sh
export TARGET_ENVIRONMENT=<environment>
source deployer/bash/shared/load_deploy_env.sh RELEASE_BUCKET

aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/bridge-factory/"
aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/bridge/"
aws s3 ls "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/entry/"
```

## 3. Choose the bridge factory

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
}
```

The owner of the PortalFactory is the environment's Portal owner (`PORTAL_OWNER`). Only that key can deploy a Portal through the factory.

## 4. Write the bridge seed

Copy the example to the bridge's ID. An app has one bridge seed for each row of its name-core seed:

```sh
cd environments/deployments/seeds/<environment>/bridges
cp example.json brg-<tag>.json         # oxide-bridge
cp example.json brg-<row>-<tag>.json   # oxide-app, once for each row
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
    "globalLimit": "…",                    // maximum deposit capacity
    "withdrawalSubsidyEnabled": true,      // false: the withdrawal and deposit subsidies pay nothing
    "withdrawalPriceFeedAddress": "0x…",   // ETH/USD feed for the subsidies; always required
    "withdrawalPriceFeedCodeHash": "0x…",
    "withdrawalFee": "…"                   // token base units taken from each withdrawal
  },

  // Can change later under the same bridge ID; the next run applies them.
  "policies": {
    "deposits": { … },                     // deposit subsidy of the bridge's row, used by name-core
    "pricing": { … }                       // plain withdrawal, stablecoin withdrawal, refund and prover subsidies
  },

  // Fixed for the life of the bridge ID: the L2 token address commits to these values.
  "token": {
    "name": "…",
    "symbol": "…",
    "decimals": 18
  },

  // The ClaimFPC that the FPC funder pays Fee Juice to. The wallet team deploys it at the address these values give.
  // Can change later under the same bridge ID; the next run deploys a new FPC funder for it.
  "claimFpc": {
    "classId": "0x…",                      // the wallet team's ClaimFPC class ID
    "salt": "0x…",                         // a field element; use a new value for each ClaimFPC
    "passwordHash": "0x…"                  // the hash of the ClaimFPC password, not the password
  }
}
```

The password hash is public in the seed, so use a long random password, for example the `BRIDGE_CLAIM_FPC_PASSWORD` that the seeder makes. Get the hash and a salt, and after you write the seed, get the ClaimFPC address to give to the wallet team:

```sh
BRIDGE_CLAIM_FPC_PASSWORD=<password> node deployer/dist/cli.js claim_fpc_password_hash
echo "0x00$(openssl rand -hex 31)"     # a salt that is less than the field modulus
node deployer/dist/cli.js derive_claim_fpc_address <environment> brg-<tag>
```

The bridge factory deploys one Portal for each underlying token and set of caps (`txAmountCap`, `rate`, `globalLimit`). Two bridges with the same underlying token on one factory must have different caps.

Every bridge deploys a `PlainWithdrawalExecutor` and a `StablecoinWithdrawalExecutor`. Each executor has its own withdrawal subsidy, and the deploy does not fund either of them. Another executor, such as the Sky executor of an sUSDS bridge, is a feature.

## 4a. Write a feature seed (optional)

A feature deploys contracts that serve bridges of the deployment, or every Portal of its L2; see [Features](deployment-model.md#features). Copy the example of the project to the feature's ID and fill every `PENDING_` value:

```sh
cd environments/deployments/seeds/<environment>/features
cp sky-example.json fea-sky-<tag>.json
cp ../../dev/features/migration-example.json fea-mig-dai-<tag>.json   # one for each old Portal
```

A feature ID with a hyphen in its key needs the `key=feature-id` form of `features`, for example `migdai=fea-mig-dai-<tag>`.

## 5. Write the name-core seed (oxide-app only)

```sh
cd environments/deployments/seeds/<environment>/name-cores
cp example.json nc-<tag>.json
```

```jsonc
{
  "deployment": {
    "feeTokenAddress": "0x…",        // the token registrations settle in; one row must hold it
    "feeTokenCodeHash": "0x…",
    "registrationMin": "…",          // the least a name registration must deposit
    "registrationFee": "…",          // charged for a name registration
    "sweepGasCeilings": {            // the most gas that a deposit subsidy pays for one sweep, by SIPA type
      "deposit": "…",
      "registration": "…",
      "add_passkey": "…"
    },
    "sweepFees": {                   // the fees of each SIPA type by row, in the row token's base units
      "deposit": {
        "dai": { "sweepTip": "…", "beneficiaryFee": "0" }  // the row key: 1 to 12 lowercase letters and digits
      },
      "registration": {
        "dai": { "sweepTip": "…", "beneficiaryFee": "0" }
      }
    },
    "droppedRegistrationFactories": [] // optional: registration factories that leave the controller whitelist; only when none of their SIPAs is pending
  }
}
// The registration amounts are in the fee token's base units.
// Each SIPA type must have a sweep gas ceiling.
// An add_passkey ceiling of 0 stops the add-passkey subsidy. The deposit and registration ceilings must be positive.
// Changing a fee value later redeploys the registration controller under the same name-core ID.
// Changing a sweep gas ceiling later sets it on each deposit subsidy; the subsidies stay.
// The rows of sweepFees are the rows of the app. Each row gets a bridge from the run, and a bridge seed for each row must exist (step 4).
// The relayer gets the sweep tip of each sweep. The fee token's row must list registration.
// Only the beneficiary row of the forwarding table can charge a beneficiary fee.
// Name-core writes the row of each token on the forwarding table, with the fees of its own SIPA factories.
// A listed row keeps its Portal, and a listed factory keeps its fees. A change to them needs a new forwarding-table ID.
// A new token, or a new SIPA factory of a listed token, joins the same table.
```

## 6. Write the forwarding-table seed (oxide-app only)

The table deploys before name-core, because each SIPA factory pins it. Its seed names the beneficiary row. Name-core writes the rows.

```sh
cd environments/deployments/seeds/<environment>/forwarding-tables
cp example.json ftb-<tag>.json
```

```jsonc
{
  "beneficiaryRow": "dai"           // the beneficiary is the FPC funder of this row's bridge; only this row can charge a beneficiary fee
}
// The beneficiary row is fixed for the forwarding-table ID, because the rows keep their fees for life.
// When the FPC funder of the beneficiary row changes, the table follows it.
```

Accounts and the resolver operator need no seed. The accounts owner is the environment's name owner. The resolver operator is `RESOLVER_OPERATOR`, which defaults to the name owner.

## 7. Adopt existing accounts contracts (optional)

An environment can already have accounts contracts that an earlier pipeline deployed: a NameRegistry, an AccountMetadataRegistry and an account factory. Registered names and user records live in them, so a new accounts ID can adopt them in place of deploying new ones.

1. Set `"allowAccountsAdoption": true` in the environment profile. Without it, the accounts stage refuses an accounts seed.
2. Write `environments/deployments/seeds/<environment>/accounts/acc-<tag>.json`:

```json
{
  "adopt": {
    "source": "<where the contracts come from>",
    "domainOwner": "0x…",                         // the NameRegistry's current domain owner, equal to DOMAIN_OWNER
    "nameRegistry": { "address": "0x…", "codeHash": "0x…" },
    "accountMetadataRegistry": { "address": "0x…", "codeHash": "0x…" },
    "accountFactory": { "address": "0x…", "codeHash": "0x…" },
    "accountImplementationCodeHash": "0x…",       // the code of the factory's implementation
    "legacyNameCore": {                           // what the NameRegistry points at now
      "registrationController": "0x…",
      "resolver": "0x…"
    }
  }
}
```

The accounts stage then deploys nothing. Etherplan verifies each contract at its address against this build, without the metadata tail of the build that deployed it, and the code hashes pin the exact code. The accounts receipt records the seed. The NameRegistry owner must be the environment's `NAME_OWNER`, and its domain owner must be the environment's `DOMAIN_OWNER`. Before the run, import the keys as the end of this step shows.

The first name-core on these accounts takes over the NameRegistry from the `legacyNameCore` contracts. From then on, the earlier pipeline's controller cannot register names or write user records.

The records of existing users name the earlier pipeline's resolver operator. To serve them, set `RESOLVER_OPERATOR` to that operator's address and import its key into `RESOLVER_OPERATOR_KEYSTORE`. The resolver operator then replaces the entry under that address, so existing users and new users resolve through the new gateway and forwarding table. The resolver operator writes its entry whatever the entry holds, so two resolver operator IDs with the same operator address overwrite each other's entry. A user whose record names another operator does not resolve until that operator's entry changes.

Import the earlier pipeline's keys with `import_legacy_keys`, after the seed is merged and before the run:

```sh
export TARGET_ENVIRONMENT=<environment> ETH_RPC_URL=<l1-rpc>
corepack yarn deploy import_legacy_keys <environment> acc-<tag> --source-profile <earlier-aws-profile> \
  --name-owner <earlier-owner-secret> --resolver-operator <earlier-operator-secret> [--domain-owner <earlier-secret>]
```

The command reads each raw key from the earlier account, and checks it against the adopted contracts: the name owner must be the NameRegistry `owner()`, the domain owner its `domainOwner()`, and the resolver operator must have an entry in the AccountMetadataRegistry. It sets `DOMAIN_OWNER` to the NameRegistry's domain owner in every case. Give `--domain-owner` only when the earlier account holds that key; a domain owner key in KMS cannot leave it. Without the key, the environment cannot sign name claims, so the names smoke of the deployment is skipped and its entry carries the warning `names-smoke-skipped`. The command shows what it would write; run it again with `--write` to write it. When the environment already holds another value, it stops; `--rotate` replaces the value after it backs it up to `oxide/<environment>/backup/legacy-key-import-<time>`.

### List the earlier Portals for clients

Clients move users from the earlier pipeline's Portals only when the app release list names those Portals. List them as one earlier release, before or after the first deployment of the environment:

```sh
TARGET_ENVIRONMENT=<environment> corepack yarn deploy backfill_legacy_release <major> "$RELEASE_BUCKET" <environment> \
  https://<earlier-manifest-domain>/<earlier-manifest>.json <label> <label>...
```

The command reads the schema 4 entries with the given labels, and shows the `apps/releases.json` with them added as the historical deployment `dep-legacy`. Its label is its deployment ID. Each entry becomes one bridge: the fields that every entry shares go on the deployment, and the other fields go on its bridge, with the earlier label as `legacyLabel`. Existing releases keep their entries and version labels. Give each additional import its own ID with `--deployment-id`, for example `dep-v5-dev-002`. Run the command again with `--write` to publish the list. A concurrent change to the list makes the write fail; read the new preview before trying again.

An import with the same ID and selected entries makes no change. The entries can be given in another order. If only the source file's hash changes, for example because it lists another deployment, the import keeps its original source URL and hash. The command rejects a changed import under the same ID, an ID used by a deployed app, and a Portal already imported under another historical ID. A change to an existing import needs a separate review.

The major version selects the destination path; historical entries do not consume release versions. The first new deployment publishes as `v<major>.0.0`, and later publications keep the history. When reading an older backfill with a version label, the publisher changes that historical label to its deployment ID and preserves the labels of actual published deployments. The import does not change `apps/current.json` or the environment's relayer manifest. Relayers do not read the app release list, so they do not serve the earlier Portals.

## 8. Merge to main

```text
environments/deployments/seeds/<environment>/bridge-factories/bfc-<name>.json   a new bridge factory only
environments/deployments/seeds/<environment>/bridges/brg-<tag>.json                  oxide-bridge
environments/deployments/seeds/<environment>/bridges/brg-<row>-<tag>.json            oxide-app, one for each row
environments/deployments/seeds/<environment>/name-cores/nc-<tag>.json                oxide-app only
environments/deployments/seeds/<environment>/forwarding-tables/ftb-<tag>.json        oxide-app only
environments/deployments/seeds/<environment>/accounts/acc-<tag>.json                 adopted accounts only
```

Open a pull request with the seeds and merge it. Runs only deploy from the refs in the profile's `ciAllowedRefs`, which default to `main`.

## 9. Check before the first run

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
cast balance "$PORTAL_OWNER" --ether --rpc-url "$L1_RPC_URL"   # Portal deployments and owner calls
cast balance <operations-funder-address> --ether --rpc-url "$L1_RPC_URL"
```

For an app, the name owner (the Portal owner unless set separately) pays the
smoke test in the underlying token:

```sh
cast balance <name-owner-address> --erc20 <fee-token-address> --rpc-url "$L1_RPC_URL"
# at least registrationMin + registrationFee + the registration beneficiary fee of the fee token's row,
# plus 1 token once a relayer serves the fee token's Portal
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
