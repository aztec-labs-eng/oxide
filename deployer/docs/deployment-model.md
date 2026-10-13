# Deployment model

Oxide is deployed as eight separate units. Every deploy leaves an immutable record. A deployment groups one record from each unit it needs, checks them together, and publishes them in manifests. Apps and relayers read those manifests to find the Portals to use and serve.

## The units

| Unit | ID prefix | What it is | Deployed by |
| --- | --- | --- | --- |
| Bridge factory | `bfc-` | The L1 contracts that every bridge of one enclave image shares: the TeeRegistry for one PCR0, the PortalFactory, the refund verifiers, and the CertManager and NitroValidator | `bridge-factory-deploy.yml` |
| Bridge | `brg-` | One Portal from a bridge factory, its periphery contracts, and the L2 token | `bridge-deploy.yml` |
| Fleet | `flt-` | The TEE enclaves that run the bridge factory's enclave image: host pool, registrar and router | `tee-release.yml`, `tee-services.yml`, `tee-infra.yml` |
| Channel | `chn-` | An L1 operation executor and an L2 broadcaster, on one L2 | `ensure-channel.yml` |
| Accounts | `acc-` | The permanent name contracts: name registry, account metadata registry, account factory | `names-deploy.yml` |
| Name-core | `nc-` | The replaceable name contracts, and the bridge's deposit addresses (SIPAs) | `names-deploy.yml` |
| Resolver operator | `rop-` | The resolver gateway and watcher, and their AWS stack | `resolver-provision.yml`, `names-deploy.yml` |
| Relayer | `rly-` | Processes L1 operations and FPC funding for the Portals it serves | `relayer-deploy.yml` |

A ninth kind, the **deployment** (`dep-`), ties the others together.

Every unit has an ID: a prefix for its kind, then a tag, such as `brg-<tag>`. An ID is a lowercase DNS label of at most 32 characters. A deployment run takes one tag of 1 to 15 characters and gives every unit the default ID `<prefix>-<tag>`; each ID can be overridden. The bridge factory ID comes from the bridge seed, because many bridges share one factory. Relayers get their own IDs.

A **host release** (`enc-`) is one enclave build: its image, its host bundle and its PCR0. It is not a unit and it has no links. A bridge factory names one host release in its seed, and its TeeRegistry accepts only that PCR0. A fleet can run any host release that has the same PCR0.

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
- **Choices start in git.** Seed files hold values such as a bridge's rates and limits, or the host release of a bridge factory.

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
| Bridge factory | Seed `deployment` values, L1 chain, L2 rollup version, owner, PCR0, TeeRegistry, PortalFactory, verifiers, CertManager and NitroValidator | None |
| Bridge | Seed `deployment` values, L1 chain, L2 rollup version, Portal, L2 token and the contracts the Portal binds | Bridge factory: any revision, fixed |
| Channel | L2 rollup version, L1 executor, L2 broadcaster | None |
| Fleet | Its bridge factory | Bridge factory: any revision, fixed |
| Accounts | Owner and domain owner | None |
| Name-core | Its accounts, first fee beneficiary | Accounts: any revision, fixed. Bridge: any revision |
| Resolver operator | Its accounts, operator address | Accounts: any revision, fixed. Name-core: exact. Bridge and channel: any revision |
| Relayer | L1 chain, L2 rollup version | None |
| Deployment | Its bridge, and its channel once added | Exact revision of every unit it groups |

A bridge factory has only fixed values, so it has one revision. Its PortalFactory owner is the environment's Portal owner, and only that owner can deploy a Portal through it. The factory makes at most one Portal for each underlying token and set of caps.

A bridge and a fleet in one deployment must link to the same bridge factory. The fleet's enclave must have the PCR0 that the factory's TeeRegistry accepts. A fleet serves every bridge of its factory, so one fleet can serve many deployments.

The relayer has no links. It reads the environment manifest and serves
the Portals its policy selects on its L2.

## Deployment manifests

A deployment names one exact record of each unit it needs. Before saving it, the deployer checks those records against each other and against the live chains. For example, it checks that the Portal is the one that the bridge factory predicts, that the Portal uses the factory's TeeRegistry, and that the TeeRegistry accepts the fleet's PCR0. Publishing it writes it to the environment's manifests.

Which units each deployment type groups, and where it is published:

```yaml
oxide-bridge:          # published to bridges/
  - bridge             # and, through it, its bridge factory
  - fleet
  - channel            # optional; with one, also listed in releases.json
oxide-app:             # published to apps/ and releases.json
  - bridge             # and, through it, its bridge factory
  - fleet
  - channel
  - accounts
  - name-core
  - resolver-operator
relayer:               # its own run, not a deployment; reads releases.json
  - relayer
  - pinned-portal
  - policy             # payout tokens, excluded Portals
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

- A Portal is listed under one deployment ID only.
- A deployment can gain a channel, then the name units, but never lose them.
  Its bridge and its channel never change.
- Apps are meant to read `apps/current.json`; that is not wired up yet.

## One run

`.github/workflows/deploy-oxide.yml` deploys one deployment. Each unit step calls that unit's own workflow, which can also be run on its own. `oxide-bridge` skips the name units and the resolver; its channel is optional.

The jobs and their order are in [Runbook: deploy Oxide](runbook-deploy-oxide.md#2-what-runs).

- **Enclave build:** the run builds the enclave and publishes a host release. No bridge is necessary for it.
- **Bridge factory:** the run deploys the bridge factory that the bridge seed names. It skips this step when that factory already has a record.
- **Approve PCR0:** the bridge factory deploy waits for a person in the `<environment>-pcr0-review` GitHub environment. That person compares the PCR0 of the factory's host release with a reproducible build before approval. This approval is the only enclave approval: the TeeRegistry then accepts that PCR0 for the life of the factory, and enclave registration on it needs no further approval.
- **Approve deployment:** a person approves the deployment before it is saved.
- **Publication** stops the run early. `plan` deploys the units and checks the deployment but saves nothing. `entry` saves the deployment record without writing manifests. `manifest` does both. `plan` is not a dry run: units are deployed.
- One run per environment at a time.

Relayers are deployed with `.github/workflows/relayer-deploy.yml`, at least one relayer ID per L2. A relayer picks up newly published Portals from the environment list.

## Next

- [Environment setup](environment-setup.md): set up an environment to deploy
  into.

## Related

- [Changing a deployment](changing-a-deployment.md): what a change to one unit
  does to the others.
- [Catalog](reference/catalog.md): where records live.
