# Local stealth-deposit deployment

The [Etherplan spec](../etherplan/stealth-deposit/main.ethp)
deploys `SIPAFactory` and `DepositSIPA`, then makes the factory owner's
`bless(DepositSIPA)` call. When enabled, it also deploys `DepositSubsidy`
against a verified ETH/USD feed and sets its deposit policy. It treats the initialized core Portal and its
underlying token as verified externals. The spec lives in its own directory so
Etherplan keeps a separate `.etherplan/` state and transaction journal from the
core deployment.

This release enables deterministic deposit SIPA clones and direct sweeps into
the Portal. It does not deploy name registration, the proof resolver, the
watcher, or a relayer. Clients can create clones with `deploySIPA` and call
`sweep` directly for this first slice.

## Prepare

Deploy and initialize the [core bridge](deployment-pipeline.md) first. Use
Node 24 and the same L1 dependency setup as the core build:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy setup_l1_dependencies
corepack yarn deploy build_l1_stealth_deposit_contracts
(cd etherplan/stealth-deposit && node ../../node_modules/etherplan/dist/cli.js validate --workspace local)
```

The build writes only `dist/l1_stealth_deposit/artifacts/`; the core artifact
directory remains available. Before planning, check the spec's chain ID,
factory owner, Portal address and code hash, underlying address and code hash,
rollup version, fee in **raw underlying-token units**, and `namestack_id` mixer. The
checked-in Portal address and code hash were verified in the 2026-09-26 local
rehearsal.
For a new local genesis or Portal generation, use the currently verified core
deployment outputs and read live code hashes with `cast codehash`. Etherplan
checks the Portal's `UNDERLYING`, `ROLLUP_VERSION`, and `$initialized` getters
before using it.

## Plan, apply, verify

Start the local network, then review the local overlay's two deploy transactions and
one owner call in a saved plan. The dev profile also plans a subsidy deployment
and owner configuration call:

```sh
export ETH_RPC_URL=http://localhost:8545
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
corepack yarn deploy run_etherplan plan etherplan/stealth-deposit local
corepack yarn deploy run_etherplan apply etherplan/stealth-deposit local
corepack yarn deploy run_etherplan verify etherplan/stealth-deposit local
```

Supply `DEPLOYER_PRIVATE_KEY` and `OWNER_PRIVATE_KEY` to `apply` through the
operator's secret environment. The local example uses the first funded L1
account for both roles. A repeat plan should reuse both contracts and find the
blessed DepositSIPA in `implementationFor(portal, 1)`.

The subsidy contract uses the Portal's underlying token as its reserve. Fund
that address separately to pay relayers; with an empty reserve, it quotes zero
and the sweep can still complete.

The factory permits one blessing for each Portal and intent. A different
DepositSIPA implementation or fee cannot replace that slot. A later generation
needs a new factory and implementation; its clone addresses will differ, so
clients and any resolver service must switch together. An underlying-token or
Portal replacement likewise requires a new DepositSIPA implementation.

For a functional smoke test after verification, predict a SIPA from a nonzero
recipient commitment, a field-safe recovery commitment, the Portal's rollup
version, and the chosen `resweepable` flag. Deploy the clone, transfer more
underlying tokens than `DEPOSIT_FEE` to it, and call `sweep` with the committed
intent data. Check the SIPA `Sweep` and Portal `Deposit` events, fee recipient
balance, and Portal token balance. This requires an initialized Portal and a
working L1→L2 Inbox; Etherplan verifies deployment and blessing, not that
application transaction.
