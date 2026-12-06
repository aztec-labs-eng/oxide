# Deploy

Aztec Labs deploys its portals with the deployer in `deployer/`. This page shows the contract calls in order, and then how the deployer runs them.

## The calls in order

1. Deploy `CertManager` and `NitroValidator`, or reuse the ones that an earlier bridge factory uses.
2. Deploy the `TeeRegistry` with the keccak256 hash of the enclave image's PCR0, the `CertManager`, the `NitroValidator`, Aztec's registry, the rollup version and the L2 recipient of registration messages. The constructor rejects a zero PCR0 hash and the hash of the debug-mode PCR0.
3. Deploy the three refund verifiers. bb generates them from the refund circuits.
4. Deploy the `PortalFactory` with its owner, the `TeeRegistry`, Aztec's registry, the rollup version and the verifiers. The constructor checks that the `TeeRegistry` serves the same rollup version.
5. Predict the portal address with `predictPortalAddress(underlying, caps)`. Compute the `OxideToken` address from its immutables: that portal, the `TeeRegistry`, the name, the symbol, the decimals and `max_note_amount`, which must equal the portal's `TX_AMOUNT_CAP`. Publish the token and call `lock_update_delay` in the same L2 transaction. `publishAndLockOxideToken` from `@oxide/oxide-client/token.js` does both.
6. As the factory owner, call `deployPortal(underlying, l2Token, caps)`. The portal reads its L2 token from the factory during construction, so the token's address can commit to the portal's address.
7. Deploy a `ProverSubsidy` for the portal and set its subsidy per claim. Deploy a `FirstProverProofSubmitter` for the rollup.
8. Build an enclave image with the registry's PCR0, run it and [register](/enclave/register) it. Run at least two enclaves.
9. Deposit, transfer and withdraw a small amount end to end. Then publish the portal, the L2 token and its immutables, the `TeeRegistry` and the enclave URL, so that wallets and relayers can find them.

## The deployer

The deployer records three kinds of unit, each with an immutable record:

| Unit | ID | Contains |
| --- | --- | --- |
| Bridge factory | `bfc-<tag>` | `TeeRegistry` for one PCR0, `PortalFactory`, refund verifiers, `CertManager` and `NitroValidator` |
| Bridge | `brg-<key>-<tag>` | One portal from the factory, its `ProverSubsidy` and `FirstProverProofSubmitter`, and its L2 token |
| Fleet | `flt-<tag>` | The hosts, registrar and router that run the factory's enclave image |

A **deployment** (`dep-<tag>`) groups one record of each unit that it needs. Before it saves a deployment, the deployer checks the records against each other and against the live chains. For example, it checks that each portal is the one that the factory predicts and that the `TeeRegistry` accepts the fleet's PCR0.

### Configuration

| Path | Holds |
| --- | --- |
| `environments/profiles/<environment>.json` | The AWS account and region, the domain, the L1 chain and Aztec's registry, and the size of the enclave fleet |
| `environments/deployments/seeds/<environment>/bridge-factories/` | One seed for each bridge factory: the rollup version |
| `environments/deployments/seeds/<environment>/bridges/` | One seed for each bridge: the underlying token and its code hash, the caps, the L2 token's name, symbol and decimals, and the subsidy settings |

### A run

The `deploy-oxide.yml` workflow deploys the bridges of one environment and their fleet:

```sh
gh workflow run deploy-oxide.yml --ref main \
  -f environment=<environment> \
  -f unit_tag=<tag> \
  -f bridges=dai,susds \
  -f publication=manifest \
  -f version_bump=patch
```

The run builds the enclave release. A new bridge factory takes that release's PCR0 for its `TeeRegistry`, with no approval step. The run then prepares the locked L2 tokens, applies the L1 contracts and the prover subsidy settings in one plan, deploys the fleet, checks the deployment and publishes it. `publication` stops the run early: `plan` deploys and checks the units but saves nothing, `entry` also saves the deployment record, and `manifest` also publishes the bridges files. `plan` is not a dry run.

### Published files

```text
https://<domain>/v<major>/<environment>/
└── bridges/
    ├── releases.json   # every bridge deployment, with a version label
    └── current.json    # the bridge deployment to use now
```

A deployment can gain bridges, but it never loses or changes one. A new bridge for a key is a new deployment. Clients use the latest deployment for deposits, and earlier deployments stay listed for withdrawals and refunds.

The full runbooks are in [`deployer/docs`](https://github.com/aztec-labs-eng/oxide/tree/main/deployer/docs).
