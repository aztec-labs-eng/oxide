# Deployment model

Oxide records three kinds of deployment unit: the bridge factory, the bridge and the fleet. Every deploy leaves an immutable record. A deployment groups one record of each unit that it needs, checks them together, and publishes them in the bridges files. Clients and roots in other repositories read those files to find the Portals and the contracts that they bind.

Oxide deploys only the bridges. zk.money deploys the app: the channel, the accounts and the names, the forwarding tables, the features, the gadgets of each bridge, the relayers and the resolver. The records and the public files that Oxide wrote for the app before the split stay where they are, and Oxide does not change them.

The L1 deployment root is `etherplan/deployment`. By default, it has one persistent Etherplan state per environment, under project `deployment` and workspace `<environment>`. A public deployment ID does not select state in this mode. Each environment has one current managed set of units in this workspace. Stable module roles keep the evidence of retained units; a new unit ID changes its existing `oxide/<environment>/<unit ID>` mixer and can replace that role. Earlier public releases keep their records for withdrawals and refunds.

Etherplan does not plan a root whose state holds a contract that the root does not declare. Before the first run after the split, remove the contracts of the moved modules from the state of the environment (`etherplan state rm`). The contracts stay on chain, and the root of zk.money takes them over.

Set `splitDeploymentWorkspaces` to `true` in `environments/profiles/<environment>.json` to select workspace `<environment>__<deployment ID>` in the same project. The setting defaults to `false`. Only `global-dev` enables it. Set it to `false` or omit it to select `<environment>` again. State remains stored under both keys: the setting selects a scope and does not move or delete state. Keep the setting, deployment ID and unit IDs stable across preparation, plan, apply, publication and retries. Prepared inputs for a different workspace are refused. Inputs without a workspace remain valid in environment-scoped mode. Historical receipts remain readable in either mode. A split receipt records its deployment ID as run evidence, and its workspace must match that ID. Without this evidence, a receipt must name the environment workspace or its own unit workspace. `DEPLOYMENT_ID` must be a lowercase DNS label of at most 32 characters. A missing or invalid ID stops preparation. The environment still selects the AWS backend resources, seed files, catalog and account. Each workspace has its own state, journal and writer lock. Receipts name the workspace that produced them. Runs remain serialized per environment because they share accounts.

Use a unique unit tag and separate deployment, bridge factory, bridge and fleet IDs for each split deployment. In split mode, published factory and bridge IDs from another workspace are refused. This guard does not detect unpublished units in another state: never share unit IDs across workspaces, even before publication. There is no automatic migration from the environment state or older unit-specific states. Use fresh IDs. Do not use a new workspace to take over their contracts. Existing records remain available for withdrawals and refunds.

## The units

| Unit | ID prefix | What it is | Deployed by |
| --- | --- | --- | --- |
| Bridge factory | `bfc-` | The L1 contracts that every bridge of one enclave image shares: the TeeRegistry for one PCR0, the PortalFactory, the refund verifiers, and the CertManager and NitroValidator. When its seed has `verification`, also the L2 contracts for verified deposits: one ZkPassportCredentials contract and one ZkPassportPolicyEvaluator contract for each provider, and one DepositAuth | `deploy-oxide.yml` through the L1 root, and through the L2 step of the root for the L2 contracts |
| Bridge | `brg-` | One Portal from a bridge factory, its FirstProverProofSubmitter, and the L2 token | `deploy-oxide.yml` through the L1 root |
| Fleet | `flt-` | The TEE enclaves that run the bridge factory's enclave image: host pool, registrar and router | `tee-release.yml`, `tee-services.yml`, `tee-infra.yml` |

A fourth kind, the **deployment** (`dep-`), ties the others together.

Every unit has an ID: a prefix for its kind, then a tag, such as `brg-<tag>`. An ID is a lowercase DNS label of at most 32 characters. A deployment run takes one tag of 1 to 15 characters and gives every unit the default ID `<prefix>-<tag>`; each ID can be overridden. The root gives each bridge a key of 1 to 12 lowercase letters or digits, and a bridge gets the default ID `brg-<key>-<tag>`. Many bridges share one bridge factory. The run gives the bridge factory to each bridge, and a bridge keeps its bridge factory for the life of its ID. A seed file does not name another unit: the run gives the unit IDs, and the published seed names them.

A **host release** (`enc-`) is one enclave build: its image, its host bundle and its PCR0. It is not a unit and it has no links. A new bridge factory takes the host release of its Deploy Oxide run, and its TeeRegistry accepts only that PCR0. A fleet can run any host release that has the same PCR0.

## Bridges

A bridge is one Portal for one token. The PortalFactory of the bridge factory deploys the Portal, and only the Portal owner can call it. The bridge module of the root deploys the contract of the bridge that the Portal does not bind: the FirstProverProofSubmitter of the rollup of the bridge.

The gadgets of a bridge, such as the FPC funder and the withdrawal executors and their subsidies, are not part of the bridge. The root of zk.money deploys them in its own bridge module, with the same bridge keys. A bridge record from before the split also names its gadgets; see [Records](#records).

A bridge deployed before Oxide dropped the ProverSubsidy also has one, and the Portal no longer pays through it. Its record names it, and a later revision of the bridge drops it.

The Portal of a new bridge comes from the PortalFactory, so the run measures its runtime hash on a fork of the L1 before it signs. The deployment root does not use a fork when its completed state has each Portal at the same address. It then takes the hashes from that state, and Etherplan compares the live code with them.

### Verified deposits

A Portal can take a deposit after an authorization from a DepositAuth contract on the L2 (see [verified_deposits.md](../../engineering-design-docs/verified_deposits.md)). The Portal names that contract in `DEPOSIT_AUTH`, and its address commits to it. Thus one Portal kind serves bridges with and without verified deposits.

- **The contracts of the bridge factory.** A bridge factory seed can have a top-level `verification` section, next to `deployment`. It has two lists: `providers` and `tiers`. A provider is one ZkPassportCredentials contract, with the ZkPassportPolicyEvaluator contract that checks its proofs. Its `service` gives the proofs that the provider accepts: those for the hostname of the wallet of the environment (`domain`), and also those of zkPassport's mock documents when `devMode` is set. Only a test environment sets `devMode`. Its `policies` give the credentials that a user can get from it. The ID of a policy comes from its owner and its `salt`. A tier of the DepositAuth contract is a credential of one policy of one provider, `{ "provider": <index>, "policy": <index> }`. The root deploys the two contracts of each provider and one DepositAuth contract, and adds each policy and each tier. The L2 deployer account owns them, and it has no power over a policy except to retire it. The DepositAuth address comes from the mixer and the bridge factory ID, and the addresses of the contracts of a provider also from the index of the provider. Thus the addresses are known before the L1 contracts, and they do not change when the lists grow.
- **The lists only grow.** A provider, a policy and a tier are fixed at their index. A later seed can add a provider, a policy of a provider or a tier at the end of its list, and the bridge factory gets a new revision. Its PortalFactory and its Portals stay the same. Before a run sends an entry, it reads the L2 and requires that the L2 holds the entries of the record, that each tier on the L2 is in the seed, and that the L2 has checkpointed each entry that it holds. Then it sends only the entries that the L2 does not hold, one contract or one entry for each transaction, so a run that stops can start again. Anyone can create a policy in a ZkPassportCredentials contract, so the run ignores a policy that the seed does not have. A seed cannot add or remove the `verification` section of a bridge factory that has a record.
- **The Portals of the bridge factory.** Each Portal of the bridge factory names its DepositAuth. A bridge seed with `"depositAuth": "none"` gives a Portal that names no DepositAuth. A Portal of a bridge factory without `verification` names none.
- **The limits of a bridge.** A bridge seed can have a top-level `verification` section with `depositLimits`: for each tier ID, the largest amount of one authorization at its Portal. It is outside the `deployment` values, so a bridge can get a limit after its first run and keep its Portal and its ID. The root sets the limits in the DepositAuth before the Portal exists, because the Portal address is known. The root sets each limit once: it refuses a seed whose limit differs from the limit on the L2, and a seed that removes a recorded limit. The root records the limits only when they are checkpointed.

- **To replace a policy.** The L2 deployer account calls `retire` on the ZkPassportCredentials contract. New credentials stop after one day, for good. A credential that a user holds stays valid until it ends, so its tier continues to work. Keep the retired policy in the seed: a later run accepts it. Add the new policy with another salt, a tier that names it, and the limit of that tier in each bridge seed. The Portals stay the same.

Nothing changes or removes a provider, a policy, a tier or a limit.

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

A bridge record from before the split also names the gadgets of the bridge and their ClaimFPC. The deployer reads such a record, and it compares only the contracts that the bridge module still deploys. Thus a run that keeps those contracts writes no new record, and the record with the gadgets stays current. A later revision does not keep the gadgets.

## Links

A record names the records it was built on. Those are its links.

- **Exact:** the unit was built on one specific record. A new upstream record
  means a new revision of this unit too.
- **Any revision:** any record under the upstream's ID will do. The upstream
  can be updated without touching this unit.
- **Fixed:** the link is one of the unit's fixed values. To point it at
  another unit, deploy a new unit with a new ID.

| Unit | Fixed for the life of its ID | Links |
| --- | --- | --- |
| Bridge factory | Seed `deployment` values, L1 chain, L2 rollup version, owner, PCR0, TeeRegistry, PortalFactory, verifiers, CertManager and NitroValidator, the DepositAuth contract when its seed has `verification`, and each recorded provider, policy and tier | None |
| Bridge | Seed `deployment` values, L1 chain, L2 rollup version, Portal, L2 token and the contracts the Portal binds, its DepositAuth among them | Bridge factory: any revision, fixed |
| Fleet | Its bridge factory | Bridge factory: any revision, fixed |
| Deployment | One unkeyed bridge, or each bridge of a key once added | Exact revision of every unit it groups |

A bridge factory gets a new revision only when its seed adds a provider, a policy or a tier. Its PortalFactory owner is the environment's Portal owner, and only that owner can deploy a Portal through it. The factory makes at most one Portal for each underlying token, set of caps and DepositAuth.

The bridges and the fleet of one deployment must link to the same bridge factory. The fleet's enclave must have the PCR0 that the factory's TeeRegistry accepts. A fleet serves every bridge of its factory, so one fleet can serve many deployments.

## Deployment manifests

A deployment (`oxide-bridge`) names one exact record of each unit that it needs: the bridges of the root, each under its key, and the fleet. Before the deployer saves it, it checks those records against each other and against the live chains. For example, it checks that the Portal is the one that the bridge factory predicts, that the Portal uses the factory's TeeRegistry, and that the TeeRegistry accepts the fleet's PCR0. Publishing it writes it to the environment's bridges files.

```text
https://<domain>/v<major>/<environment>/
├── bridges/
│   ├── releases.json   # every bridge deployment, labelled by version, and the bridge views of the app
│   │                   # deployments from before the split, under their IDs and labels
│   └── current.json    # the bridge deployment to use now
├── apps/               # written for the app deployments before the split; Oxide does not change it
└── releases.json       # the deployments with a channel, for relayers; Oxide does not change it

# <domain>   from environments/profiles/<environment>.json
# <major>    from the GitHub variable OXIDE_MAJOR_VERSION (default 1)
```

- Schema 5: each deployment lists its bridges, one for each Portal. The bridge holds the Portal's fields and its key; the deployment holds the fields its bridges share.
- Each deployment names `portalOwner`, the owner of its PortalFactory. Each bridge names `portalCodeHash`, the runtime code hash of its Portal, `underlyingCodeHash`, the runtime code hash of its underlying token, and `l2TokenImmutables`, the immutables of its L2 token. A root in another repository that reuses a Portal reads these values from `bridges/releases.json`.
- A bridge with a deposit limit also names `verification`: the DepositAuth contract of its bridge factory, and each tier that has a limit at its Portal, with the ZkPassportCredentials contract and the policy of the tier, and the limit of one authorization. A wallet reads them to ask for a credential and an authorization.
- Before the split, the bridges file listed the bridge view of each app deployment, under the ID and the label of the app. These views stay as history, and they keep their labels. A new bridge deployment gets the next version label after the highest label in the file, so labels never collide. A bridge deployment cannot take the ID of an app view, and it cannot take the ID of backfilled history (`legacySource`), which is labelled by its ID.
- A deployment can gain bridges but never lose one or change one under its key. A new bridge for a key is a new deployment. Clients use the latest deployment for deposits; the earlier ones stay listed for withdrawals and refunds.
- A new revision of a deployment replaces its object in each public file. The object keeps the earlier values in `revisions`, oldest first. Each revision holds the `updatedAt` and `gitSha` of the replaced object and the values that the new revision overwrote or removed, in the shape of the entry. A changed bridge holds its `bridgeId`, and its `key` when it has one. Added values are not recorded.
- The app files and the environment's `releases.json` list the deployments that have a channel. A bridge deployment has no channel, so the publisher does not write them. Their last versions stay where they are, with the hosts of the legacy `*.v4.json` files, for the clients that still read them.

## One run

`.github/workflows/deploy-oxide.yml` deploys the bridges of one root, and their fleet. The jobs and their order are in [Runbook: deploy Oxide](runbook-deploy-oxide.md#2-what-runs).

- **Enclave build:** the run builds the enclave and publishes a host release. No bridge is necessary for it.
- **Bridges:** the input `bridges` gives the key of each bridge. The root prepares the locked L2 tokens, then applies one L1 graph for the factory and the bridges.
- **Bridge factory:** a new bridge factory deploys the TeeRegistry with the PCR0 of the run's host release, with no approval step. The TeeRegistry accepts that PCR0 for the life of the factory, and enclave registration on it needs no approval. A PCR0 that no enclave gives shows at once: no enclave of the fleet can register.
- **Composition:** one job checks the records and the live chains. It then saves the entry and publishes the bridges files as `publication` selects. There is no separate approval job.
- **Publication** stops the run early. `plan` deploys the units and checks the deployment but saves nothing. `entry` saves the deployment record without writing manifests. `manifest` does both. `plan` is not a dry run: units are deployed.
- One run per environment at a time.

## Next

- [Environment setup](environment-setup.md): set up an environment to deploy
  into.

## Related

- [Changing a deployment](changing-a-deployment.md): what a change to one unit
  does to the others.
- [Catalog](reference/catalog.md): where records live.
- [Local bridges](local-bridges.md): the same root on a local Aztec network.
