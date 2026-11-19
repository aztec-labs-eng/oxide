# Deployment model

Oxide is deployed as ten separate units. Every deploy leaves an immutable record. A deployment groups one record from each unit it needs, checks them together, and publishes them in manifests. Apps and relayers read those manifests to find the Portals to use and serve.

## The units

| Unit              | ID prefix | What it is                                                                                                                                                                    | Deployed by                                            |
| ----------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Bridge factory    | `bfc-`    | The L1 contracts that every bridge of one enclave image shares: the TeeRegistry for one PCR0, the PortalFactory, the refund verifiers, and the CertManager and NitroValidator | `bridge-factory-deploy.yml`                            |
| Bridge            | `brg-`    | One Portal from a bridge factory, its periphery contracts, and the L2 token                                                                                                   | `bridge-deploy.yml`                                    |
| Fleet             | `flt-`    | The TEE enclaves that run the bridge factory's enclave image: host pool, registrar and router                                                                                 | `tee-release.yml`, `tee-services.yml`, `tee-infra.yml` |
| Channel           | `chn-`    | An L1 operation executor and an L2 broadcaster, on one L2                                                                                                                     | `ensure-channel.yml`                                   |
| Accounts          | `acc-`    | The permanent name contracts: name registry, account metadata registry, account factory                                                                                       | `names-deploy.yml`                                     |
| Forwarding table  | `ftb-`    | The table that routes each token of a SIPA to its bridge's Portal                                                                                                             | `names-deploy.yml`                                     |
| Name-core         | `nc-`     | The replaceable name contracts, the deposit address (SIPA) implementations, and the deposit subsidy of each forwarding-table row                                              | `names-deploy.yml`                                     |
| Resolver operator | `rop-`    | The resolver gateway and watcher, and their AWS stack                                                                                                                         | `resolver-provision.yml`, `names-deploy.yml`           |
| Relayer           | `rly-`    | Processes L1 operations and FPC funding for the Portals it serves                                                                                                             | `relayer-deploy.yml`                                   |
| Feature           | `fea-`    | Contracts that serve bridges, or every Portal of the L2, and that are not part of a bridge, such as another withdrawal executor or an escrow factory                          | `feature-deploy.yml`                                   |

An eleventh kind, the **deployment** (`dep-`), ties the others together.

Every unit has an ID: a prefix for its kind, then a tag, such as `brg-<tag>`. An ID is a lowercase DNS label of at most 32 characters. A deployment run takes one tag of 1 to 15 characters and gives every unit the default ID `<prefix>-<tag>`; each ID can be overridden. Many bridges share one bridge factory. The run gives the bridge factory to each bridge, and a bridge keeps its bridge factory for the life of its ID. A seed file does not name another unit: the run gives the unit IDs, and the published seed names them. An app deploys one bridge for each row of its forwarding table, with the default ID `brg-<row>-<tag>`. Relayers get their own IDs.

## Bridges and the forwarding table

A bridge is one Portal for one token, so an app with several tokens has several bridges. A user's deposit address (SIPA) commits to a forwarding table, not to a Portal. The table has one row for each token: the bridge that receives the token, and the fees of each intent. A SIPA reads the row when it sweeps.

The table is append-only:

- A revision can add a row, add an intent to a row, or change the beneficiary. The table and every deposit address stay the same.
- The beneficiary is the FPC funder of the bridge of one row, the beneficiary row. Only that row can charge a beneficiary fee, because the FPC funder converts only its own token. When that bridge gets a new FPC funder, the table beneficiary follows it.
- A listed row keeps its Portal and the fees of its listed intents. The deployer stops a run that would change them.
- A new bridge for a listed token (for example after a new PCR0), a new fee for a listed intent, new table code, or a new L2 needs a new table. Users then get new deposit addresses. The old table stays approved, so its SIPAs still sweep to the old Portals.

The rows come from the table seed, which holds the fees, and from the bridge records of the run, which name the bridge of each row.

Name-core serves the table. It approves the table on its SIPA factory, adds the FPC funder of the fee token's row as a registration beneficiary, and deploys the deposit subsidy of each row. These calls write to name-core's own contracts, so name-core follows each table revision. Each deposit subsidy pays only the sweeps that the channel's executor relays, and takes that executor as a constructor input. Thus name-core binds the channel on the table's L2.

A **host release** (`enc-`) is one enclave build: its image, its host bundle and its PCR0. It is not a unit and it has no links. A new bridge factory takes the host release of its Deploy Oxide run, and its TeeRegistry accepts only that PCR0. A fleet can run any host release that has the same PCR0.

## Features

A bridge always deploys one `PlainWithdrawalExecutor` and one `StablecoinWithdrawalExecutor`, with the same withdrawal fee. Each executor has its own withdrawal subsidy, and the bridge seed has a withdrawal pricing for each of the two subsidies. The plain withdrawal executor creates its subsidy, which also gets the refund pricing. The stablecoin withdrawal executor's subsidy is a contract of the bridge's Etherplan project. It pays the withdrawals that a contract with the code of the `OperationExecutor` relays. Thus a bridge needs no channel, and the compose step checks that this subsidy trusts the channel's executor. The plain withdrawal executor is the default executor of the Portal: withdrawals with the plain payload, the refund flows and the escrow withdrawals use it. A wallet that sends the stablecoin payload names the stablecoin withdrawal executor. The manifest names it in `stablecoinWithdrawalExecutor`, and its subsidy in `stablecoinWithdrawalSubsidy`, of each bridge whose revision deployed them. The Portal does not bind an executor, so other executors can serve the same Portal. A feature deploys those contracts, and other contracts that serve bridges, such as escrow factories. A contract that serves more than one Portal, such as an escrow factory that moves funds from one Portal to another, or an executor that any Portal can name, is a feature.

A feature seed names an Etherplan project under `etherplan/features/<project>/`, the L2, the bridges that the contracts bind, and the other variables of the project. The seed binds each role to a bridge key, not to a bridge ID. In an app, a key is a forwarding-table row. In an oxide-bridge deployment, the input `bridge_key` gives the key of its bridge. The run gives the bridge ID of each key, so one seed serves the bridges of each deployment:

```jsonc
// environments/deployments/seeds/<environment>/features/fea-<key>-<tag>.json
{
  "project": "sky", // etherplan/features/sky
  "rollupVersion": "<rollup-version>", // the L2 of the bridges
  "bridges": { "sUsds": "susds" }, // role → bridge key
  "variables": { "skyDaiAddress": "0x…" }, // the other variables that the project declares
}
```

For each role, the deploy writes the variables `<role>Portal`, `<role>PortalCodeHash`, `<role>Underlying`, `<role>PlainWithdrawalExecutor` and `<role>FpcFunder` from the current revision of the bridge, when the project declares them. It also writes `chainId`, `mixer`, `owner` (the Portal owner) and `rollupVersion`. A seed can set a variable such as `daiPortal` itself, for a Portal of another environment.

A constructor that creates a contract cannot be proved by receipt-block replay. For each contract with `creation_proof_mode = "pinned_runtime"`, the deploy computes the runtime hashes on a fork of the L1 before it signs, and passes them as `<contract>CodeHash` and `<contract><Getter>CodeHash`. A getter in capitals, such as `SUBSIDY`, becomes `Subsidy`.

Etherplan declares deployments, calls and checks. The migration subsidy configuration is a checked call on the constructor-created subsidy. Its getter, CREATE nonce and runtime pin belong to the parent deployment. The deployer validates seed values and computes pins before the complete root plan. Project sources do not supply executable configuration hooks.

The **migration** feature (`etherplan/features/migration/`) moves funds from an old Portal, for example a Portal of the previous rollup version, to a new bridge of the same underlying token. It binds the new bridge as role `destination`, and its seed sets the old Portal as `sourcePortal`. It deploys one `MigrationExecutor`. A withdrawal or a refund of the old Portal that names the executor deposits the funds into the new Portal. The executor's constructor creates a `MigrationSubsidy`, which pays relayers in `payoutToken`, such as DAI. The subsidy pays only callers that run the code `operationExecutorCodeHash`, which must be the code hash of the channel's executor. The subsidy keeps this one hash for its full life, so new OperationExecutor code needs a new migration executor (see [Changing a deployment](changing-a-deployment.md#operationexecutor-code-of-a-migration-feature)). Get the hash from `executor.codeHash` in the channel record. Before the channel exists, get it from the built `OperationExecutor`: the contract has no constructor and no immutables, so its code hash is the keccak256 of its built runtime code. The subsidy pays only after the old Portal is frozen. Etherplan sets the subsidy config from the seed variables `targetRelayerProfit`, `maxSubsidyPerOperation` and `minMigratedAmount`. In production, set `targetRelayerProfit` to 0.1 DAI (`100000000000000000`), the same value as the bridge seeds, and `minMigratedAmount` to approximately 1 token. The relayer never submits an operation with a zero profit. See the [migration subsidy README](../../l1-contracts/src/periphery/migration/README.md). The deployer does not fund the subsidy: funding remains an explicit operation. One migration feature serves one old Portal, so two old Portals need two feature seeds.

The **swap** feature (`etherplan/features/swap/`) deploys one `SwapEscrowFactory` for swap-on-withdraw. It binds the DAI bridge as role `dai`. A withdrawal of that Portal pays an escrow address through the plain withdrawal executor, and the escrow swaps the DAI to USDC, USDT, ETH or DAI for its recipient. The factory's constructor creates the `SwapEscrow` implementation. The seed sets the tokens, the Uniswap router, the Curve 3pool, the DAI/WETH pair and the ETH/USD feed, each with its code hash; the DAI token is the bridge's underlying. A client finds the factory of a bridge in the feature with `"project": "swap"` that binds the bridge, at `contracts.swapEscrowFactory`. A bridge of a deployment without features names it in `swapEscrowFactoryV2`.

The **cctp** feature (`etherplan/features/cctp/`) deploys one `CCTPBridgeEscrowFactory` for bridge-on-withdraw through CCTP V2. It binds the DAI bridge as role `dai`. A withdrawal of that Portal pays an escrow address through the plain withdrawal executor, and the escrow swaps the DAI to USDC on the Curve 3pool and burns the USDC through the CCTP TokenMessenger for its recipient on another chain. The factory's constructor creates the `CCTPBridgeEscrow` implementation. The seed sets USDC, the Curve 3pool and the TokenMessenger, each with its code hash, and the CctpForwarder on HyperEVM, which has no code on L1. A client finds the factory of a bridge in the feature with `"project": "cctp"` that binds the bridge, at `contracts.cctpBridgeEscrowFactory`. A bridge of a deployment without features names it in `cctpBridgeEscrowFactory`.

The **across** feature (`etherplan/features/across/`) deploys one `AcrossBridgeEscrowFactory` for bridge-on-withdraw through Across. It binds the DAI bridge as role `dai`. A withdrawal of that Portal pays an escrow address through the plain withdrawal executor, and the escrow swaps the DAI to USDC or USDT on the Curve 3pool and deposits it on the Across SpokePool for its recipient on another chain. The factory's constructor creates the `AcrossBridgeEscrow` implementation. The seed sets USDC, USDT, the Curve 3pool and the SpokePool, each with its code hash. A client finds the factory of a bridge in the feature with `"project": "across"` that binds the bridge, at `contracts.acrossBridgeEscrowFactory`. A bridge of a deployment without features names it in `acrossBridgeEscrowFactory`.

The **multistep** feature (`etherplan/features/multistep/`) deploys one `MultiStepExecutor` and the adapters that its routes call. The executor and the adapters hold no state and serve every Portal of the L2, so the feature binds no bridge. The seed sets the contract that each adapter takes at construction, with its code hash. The Sky converter adapter is deployed when the seed sets the Sky converter (`skyDaiUsdsAddress`), on any chain.

A feature binds each bridge by identity: any revision of the bridge serves. A run without bridge keys, such as a `feature-deploy.yml` run without `bridges`, keeps the bridges of the feature's current revision. A feature that binds no bridge needs no keys. A deployment lists a feature only when every bridge it binds is a bridge of the deployment. When the deployment has a channel, a feature variable `operationExecutorCodeHash` must be the code hash of the channel's executor. The entry lists the feature's project, its bridges by role, its contract addresses, the addresses of the contracts that their constructors created (`<contract><Getter>`), and all the variables of its seed:

```jsonc
"features": {
  "fea-sky-v5": {
    "project": "sky",
    "bridges": { "sUsds": "brg-susds-v5" },
    "contracts": { "skyWithdrawalExecutor": "0x…", "skyWithdrawalExecutorSubsidy": "0x…", "skyEscrowFactory": "0x…", "skyEscrowFactoryImplementation": "0x…" },
    "variables": { "skyDaiAddress": "0x…", "skyDaiCodeHash": "0x…", "…": "…" }  // every variable of the seed
  },
  "fea-mig-dai-v6": {
    "project": "migration",
    "bridges": { "destination": "brg-dai-v6" },
    "contracts": { "migrationExecutor": "0x…", "migrationExecutorSubsidy": "0x…" },
    "variables": {
      "sourcePortal": "0x…", "sourcePortalCodeHash": "0x…",
      "payoutToken": "0x…", "payoutTokenCodeHash": "0x…",
      "priceFeed": "0x…", "priceFeedCodeHash": "0x…",
      "operationExecutorCodeHash": "0x…",
      "targetRelayerProfit": "100000000000000000", "maxSubsidyPerOperation": "…", "minMigratedAmount": "1000000000000000000"
    }
  }
}
```

A client finds the migration executor of an old Portal in the feature with `"project": "migration"` and `variables.sourcePortal` equal to that Portal.

An experiment's feature project is one of the experiment's folders (see `AGENTS.md`).

## Records

Every unit deploy ends with a record: a small JSON file that says what was
deployed. The deployer writes it only after checking the unit is live. Records
are kept in the private catalog at
`<catalogPrefix>deployments/<kind>/<id>/<sha256>.json`.

- **Never edited.** A deploy that changes something writes a new record that
  names the one before it.
- **One pointer.** `current.json` beside the records names the latest one. A
  run moves it only if no other run moved it first.
- **Safe to rerun.** A new commit or timestamp is not a change. A rerun that
  changes nothing writes nothing.
- **Some values are fixed.** Each unit has values that stay fixed for the life
  of its ID. A new value needs a new ID.
- **Choices start in git.** Seed files hold values such as a bridge's rates and limits, or the L2 of a bridge factory.

## Links

A record names the records it was built on. Those are its links.

- **Exact:** the unit was built on one specific record. A new upstream record
  means a new revision of this unit too.
- **Any revision:** any record under the upstream's ID will do. The upstream
  can be updated without touching this unit.
- **Fixed:** the link is one of the unit's fixed values. To point it at
  another unit, deploy a new unit with a new ID.

| Unit              | Fixed for the life of its ID                                                                                                              | Links                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Bridge factory    | Seed `deployment` values, L1 chain, L2 rollup version, owner, PCR0, TeeRegistry, PortalFactory, verifiers, CertManager and NitroValidator | None                                                                                        |
| Bridge            | Seed `deployment` values, L1 chain, L2 rollup version, Portal, L2 token and the contracts the Portal binds                                | Bridge factory: any revision, fixed                                                         |
| Channel           | L2 rollup version, L1 executor, L2 broadcaster                                                                                            | None                                                                                        |
| Fleet             | Its bridge factory                                                                                                                        | Bridge factory: any revision, fixed                                                         |
| Accounts          | Owner and domain owner                                                                                                                    | None                                                                                        |
| Forwarding table  | Owner, L2 rollup version, first beneficiary, table address, the Portal and listed fees of each row                                        | The bridge of each row: any revision                                                        |
| Name-core         | Its accounts, first registration beneficiary                                                                                              | Accounts: any revision, fixed. Forwarding table: exact. Channel: any revision               |
| Resolver operator | Its accounts, operator address                                                                                                            | Accounts: any revision, fixed. Name-core: exact. Forwarding table and channel: any revision |
| Relayer           | L1 chain, L2 rollup version                                                                                                               | None                                                                                        |
| Feature           | Etherplan project, L1 chain, L2 rollup version                                                                                            | The bridge of each role: any revision, fixed                                                |
| Deployment        | A bridge deployment: its bridge. An app: its accounts. Its bridges and its features once added                                            | Exact revision of every unit it groups                                                      |

A bridge factory has only fixed values, so it has one revision. Its PortalFactory owner is the environment's Portal owner, and only that owner can deploy a Portal through it. The factory makes at most one Portal for each underlying token and set of caps.

The bridges and the fleet of one deployment must link to the same bridge factory. The fleet's enclave must have the PCR0 that the factory's TeeRegistry accepts. A fleet serves every bridge of its factory, so one fleet can serve many deployments.

The relayer has no links. It reads the environment manifest and serves
the Portals its policy selects on its L2.

## Deployment manifests

A deployment names one exact record of each unit it needs. Before saving it, the deployer checks those records against each other and against the live chains. For example, it checks that the Portal is the one that the bridge factory predicts, that the Portal uses the factory's TeeRegistry, and that the TeeRegistry accepts the fleet's PCR0. Publishing it writes it to the environment's manifests.

Which units each deployment type groups, and where it is published:

```yaml
oxide-bridge: # published to bridges/
  - bridge # and, through it, its bridge factory
  - fleet
  - channel # optional; with one, also listed in releases.json
  - features # optional; each binds only bridges of the deployment
oxide-app: # published to apps/ and releases.json
  - bridges # one for each forwarding-table row, all on one bridge factory
  - fleet
  - channel
  - accounts
  - forwarding-table
  - name-core
  - resolver-operator
  - features # optional; each binds only bridges of the deployment
relayer: # its own run, not a deployment; reads releases.json
  - relayer
  - pinned-portal
  - policy # payout tokens, excluded Portals
```

Where the manifests live:

```text
https://<domain>/v<major>/<environment>/
├── bridges/
│   ├── releases.json   # every oxide-bridge deployment, labelled by version
│   └── current.json    # the bridge deployment to use now
├── apps/
│   ├── releases.json   # every oxide-app deployment, labelled by version
│   └── current.json    # the app deployment to use now
└── releases.json       # every deployment with a channel, labelled by ID; relayers read this

# <domain>   from environments/profiles/<environment>.json
# <major>    from the GitHub variable OXIDE_MAJOR_VERSION (default 1)
# There is no current.json at the environment level.
```

- Schema 5: each deployment lists its bridges, one for each Portal. The bridge holds the Portal's fields; the deployment holds the fields its bridges share.
- Each bridge in a newly composed deployment includes `l2TokenImmutables` from its receipt's `l2Deployment.immutables`: `portal`, `teeRegistry`, `name`, `symbol`, `decimals`, and `maxNoteAmount`. Addresses are hex strings, `decimals` is a number, and `maxNoteAmount` is a decimal string. Earlier entries can omit this field; compose and publish the deployment again to add it.
- A bridge that stays in a later deployment is listed under each of them. Readers serve each Portal once.
- A deployment can gain a channel or move to another channel, but never lose its channel. A bridge deployment's bridge never changes.
- A deployment can gain features but never lose one: withdrawals and escrows name their contracts. A deployment with features lists them under `features`.
- An app can gain bridges, one for each new forwarding-table row, but never lose one or change one. A new bridge for a row is a new deployment. Wallets use the latest deployment for deposits; the earlier ones stay listed for withdrawals and refunds.
- So a deployment ID changes only when a Portal would move or leave, because that needs a migration. A new forwarding table or a new channel is a revision of the same deployment.
- A new revision of a deployment replaces its object in each public file. The object keeps the earlier values in `revisions`, oldest first. Each revision holds the `updatedAt` and `gitSha` of the replaced object and the values that the new revision overwrote or removed, in the shape of the entry. A changed bridge holds its `bridgeId`, and its `key` when it has one. Added values are not recorded, so a revision that only adds values does not add an item. The publisher compares each new object with the stored public object, so a catalog revision that was not published is merged into the next one.
- Apps are meant to read `apps/current.json`; that is not wired up yet.
- Backfilled history in `apps/releases.json` has a `legacySource` and uses its deployment ID as its label. It preserves earlier Portals for migration and does not consume a release version. The first new app in a major path is `v<major>.0.0`.

## One run

`.github/workflows/deploy-oxide.yml` deploys one complete L1 root. It prepares and checks L2 tokens and the optional broadcaster first. It then assembles every selected factory, bridge, feature, account, channel, table and name-core module into one saved plan and apply. Independent image and resolver preparation can overlap this work. `oxide-bridge` skips the name units and the resolver; its channel is optional.

The root workspace is `<environment>__<deployment-id>`. It owns one backend scope, journal and state. The generated source snapshots preserve explicit unit mixers and constructor inputs. Public module outputs replace internal address plumbing. Root-owned unit workflows only verify and publish views after the complete apply succeeds. They check live code, conditions and root journal lineage. Unit records add `etherplanRoot.workspace`; standalone writes to those units are blocked. Use fresh dev unit IDs for the first root deployment. Existing unit-state adoption is not automatic.

All approvals precede name-core activation. A configured finality depth must pass before state and successful publication. Removing an owned module contract blocks the next root plan. A change to a declared producer output also changes its consumer's reviewed inputs or produces a conflict.

The jobs and their order are in [Runbook: deploy Oxide](runbook-deploy-oxide.md#2-what-runs). A host release pins the enclave PCR0 used by a new bridge factory. A person approves the deployment entry before publication. `plan` sends and verifies the deployment but stops before entry publication. `entry` saves the entry without writing manifests. `manifest` does both. Run one deployment per environment at a time.

Relayers are deployed with `.github/workflows/relayer-deploy.yml`, at least one relayer ID per L2. A relayer picks up newly published Portals from the environment list.

## Next

- [Environment setup](environment-setup.md): set up an environment to deploy
  into.

## Related

- [Changing a deployment](changing-a-deployment.md): what a change to one unit
  does to the others.
- [Catalog](reference/catalog.md): where records live.
