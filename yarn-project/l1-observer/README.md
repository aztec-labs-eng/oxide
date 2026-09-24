# L1 observer

The L1 observer runs every five minutes in AWS Lambda. It reads the deployment environment manifest and publishes protocol statistics from one L1 block.

The manifest is the v4 deployment-env document. Its `deployments` list holds one self-contained entry per portal, and each entry carries the chain handles the portal was deployed with. Every listed deployment is supported. The observer rejects a document with another `schemaVersion`, a missing or empty `deployments` list, an entry with a missing or malformed field, or two entries that share a portal or a label. The observer publishes one token symbol and one decimal scale, so the entries must agree on `chainId` and `token`. A document whose entries disagree on one of these two fields fails the invocation, and the observer publishes no metric. The entries may differ on `nameRegistry`, `sipaFactory` and `accountFactory`. An environment-layer redeploy gives the new registry generation new addresses, and it does not rewrite an older entry, so one manifest can hold more than one generation.

`oxide.l1_observer.portal_escrow_balance` is the sum of the underlying ERC-20 balance in each unique portal address in the manifest.

The portal balance metric excludes unswept SIPA balances, subsidy reserves, and FPC-funder balances. It includes unreleased processor and prover tips and direct transfers of the underlying token to a portal. The observer reads the token symbol and decimals from the ERC-20 contract. It uses the token address if the contract does not return a valid symbol. It reports balances smaller than 0.000001 token as zero.

`oxide.l1_observer.sipa.deployed` is the total number of clone deployments through the distinct SIPA factories in the manifest. It includes deposit SIPAs, registration SIPAs, and clones of other implementations because factory deployment is permissionless. It excludes counterfactual SIPAs that were resolved or funded but not deployed.

`oxide.l1_observer.account.deployed` is the total number of account clones deployed through the distinct account factories in the manifest.

The observer derives each of these two counts from the account nonce of each factory. It subtracts the initial nonce of the factory, which is one plus the number of contracts that the factory constructor created. It reads that number from the chain. It counts the `CREATE` addresses of the factory, from nonce 1 up to the first address that holds no code. Both factories deploy each clone with `CREATE2`, whose address does not come from the factory nonce, so only a constructor creation occupies a `CREATE` address. The invocation fails if a factory address holds no contract.

The observer also publishes current protocol funding and status:

- `oxide.l1_observer.portal.frozen` is the number of portals in the manifest with `$frozen()` set.
- `oxide.l1_observer.deposit_subsidy.balance` and `oxide.l1_observer.withdrawal_subsidy.balance` are the total portal-token balances held by the distinct subsidy contracts in the manifest.
- `oxide.l1_observer.fpc_funder.balance` and `oxide.l1_observer.fpc_funder.bounty` are the total input-token balance and currently quoted caller bounty from the distinct FPC funders in the manifest.

The observer also publishes one series per watched portal, labelled with the manifest `label` (`oxide.l1_observer.portal_label`). A watched portal is a current manifest entry, or a portal that an earlier invocation saw in the manifest. The observer keeps watching a portal after the manifest drops it, because a retired or frozen portal can still hold funds that users can refund. It reads these values at the latest block:

- `oxide.l1_observer.portal.balance` is the portal's underlying token balance.
- `oxide.l1_observer.portal.is_frozen` is 1 when the portal is frozen and 0 otherwise.
- `oxide.l1_observer.portal.net_outflow` is the token transferred out of the portal minus the token transferred in, over the last 300 blocks (about one hour). It counts every ERC-20 `Transfer`, so it also sees a path that emits no portal event.
- `oxide.l1_observer.portal.deposit_subsidy.balance` and `oxide.l1_observer.portal.withdrawal_subsidy.balance` are the balances of the entry's subsidy contracts. A retired portal has no entry, so it has no subsidy series.

Three gauges show whether the observer reads current data: `oxide.l1_observer.head_block.age` and `oxide.l1_observer.finalized_block.age` are the seconds since the timestamps of the latest and finalized blocks, and `oxide.l1_observer.event_scan.lag` is the number of finalized blocks the event cursor has not scanned. A responsive RPC that serves old blocks raises the ages.

The observer scans finalized L1 logs and publishes cumulative deposit, withdrawal, tip-release, and registration counts and token amounts. It reads portal events from every watched portal. It reads registration-controller updates from every distinct name registry in the manifest, and registration events from every known controller. The first invocation starts at the latest finalized block and does not backfill earlier events. One SSM parameter stores the last processed finalized block, cumulative totals, known registration controllers, the watched portals, each rollup's last proven checkpoint and when it changed, and the time of the last FPC funding. Each invocation scans at most 2,000 blocks, so it catches up over multiple runs after a long outage.

The observer counts key, admin, swap and funding events in the finalized blocks of each run. It publishes `oxide.l1_observer.protocol_event.count` with the kind in `oxide.l1_observer.event`:

- `tee_added_registrar`, `tee_added_other` and `tee_added_unverified` split portal `TEEAdded` events by transaction sender. A sender that equals a manifest `registrarAddress` is ours. Until the manifest names a registrar, every registration is unverified.
- `tee_pcr0_approved` and `portal_frozen` count `TEEPcr0Approved` and `Frozen` on watched portals.
- `ownership_transferred`, `registry_admin_changed`, `implementation_blessed`, `deposit_config_set` and `bundler_allowed` count admin events on the portals, subsidies, SIPA factory, name registry and paymaster.
- `subsidy_defunded` counts token transfers from a subsidy contract to its owner, because `defund()` emits no event of its own.
- `swap_escrow_executed`, `swap_escrow_recovered` and `fpc_funded` count swap-on-withdraw outcomes and FPC funding.

Two more gauges come from the same SSM state. `oxide.l1_observer.rollup.proven_age` is the time since the proven checkpoint of a current portal rollup last advanced. `oxide.l1_observer.fpc_funder.unfunded_age` is the time since the last `Funded` event while a funder offers a caller bounty, and zero otherwise.

The Lambda reads `OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID` from AWS Secrets Manager. It reads `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL` on each invocation. `OXIDE_L1_OBSERVER_STATE_PARAMETER` identifies its runtime SSM state. `OXIDE_L1_OBSERVER_VERSION` identifies the deployed image in telemetry.
