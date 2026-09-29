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

The observer scans finalized L1 logs and publishes cumulative deposit, withdrawal, tip-release, and registration counts and token amounts. It reads portal events from every portal in the manifest. It reads registration-controller updates from every distinct name registry in the manifest, and registration events from every known controller. The first invocation starts at the latest finalized block and does not backfill earlier events. One SSM parameter stores the last processed finalized block, cumulative totals, and known registration controllers. Each invocation scans at most 2,000 blocks, so it catches up over multiple runs after a long outage.

## L2 checks

The observer also reads the L2 chain of each manifest entry. It reads the Aztec node URL of each entry, and the node API key when the label uses one, from the desired runtime document of its label at `<OXIDE_L1_OBSERVER_VERSIONS_PARAMETER_PREFIX>/<label>/desired-runtime`. It skips a label without that document, because a label that predates the desired-state deploy has none. It rejects a node that serves a rollup other than the entry's `rollupVersion`.

Each L2 check has a time limit, so a node that does not answer cannot stop the L1 metrics. A failed check keeps the labels that worked and counts once in `oxide.l1_observer.check.failed`, so one run counts once per check that fails. The `oxide.l1_observer.check_name` attribute names the check: `nodes`, `l2_tips`, `withdrawals`, or `sipa_sweeps`.

Each L2 metric carries the `oxide.l1_observer.deployment_label` attribute with the manifest label.

- `oxide.l1_observer.l2.proven_tip_age` and `oxide.l1_observer.l2.finalized_tip_age` are the ages, in seconds, of the proven and finalized L2 tips of the entry's rollup, from their block timestamps.
- `oxide.l1_observer.l2.proven_tip_overdue` is the part of the proven tip age, in seconds, beyond the proof submission window of the rollup: the epoch duration times one plus the proof submission epochs. It is zero while the rollup proves on time. A user can claim a withdrawal on L1 only after the rollup proves its burn block.
- `oxide.l1_observer.l2.proven_tip_block` is the block number of the proven tip.
- `oxide.l1_observer.withdrawal.unclaimed` is the number of unclaimed withdrawals of the entry. A withdrawal is unclaimed when its burn block is at or below the proven L2 tip, its withdrawal id is not spent on the portal, and its burn block is older than `OXIDE_L1_OBSERVER_WITHDRAWAL_STUCK_AFTER_SECONDS`. The observer scans the `withdrawalPublishing` logs of the L2 token in the last `OXIDE_L1_OBSERVER_WITHDRAWAL_LOOKBACK_BLOCKS` blocks below the proven tip. On a frozen portal it scans only the blocks up to the freeze checkpoint, because the portal still pays those withdrawals.
- `oxide.l1_observer.withdrawal.unclaimed_volume` is the total amount of the unclaimed withdrawals, in underlying token units, before tips. It carries the token symbol attribute.
- `oxide.l1_observer.withdrawal.unclaimed_oldest_age` is the age, in seconds, of the oldest unclaimed withdrawal, from its burn block timestamp. It is zero when the entry has none.
- `oxide.l1_observer.sipa_sweep.open` is the number of SIPAs of the entry with a sweep broadcast on L2 that still hold a balance of the swept token. `oxide.l1_observer.sipa_sweep.unswept` counts those whose broadcast is older than `OXIDE_L1_OBSERVER_SIPA_STUCK_AFTER_SECONDS` and whose balance is above the deposit fee, `oxide.l1_observer.sipa_sweep.dust` counts those at or below the fee, and `oxide.l1_observer.sipa_sweep.unswept_oldest_age` is the age, in seconds, of the oldest one, from the block timestamp of its broadcast.

### SIPA sweep state

The resolver broadcasts every sweep through the entry's `l2Broadcaster`. The broadcast log carries no payload: the SIPA and the token live in the broadcast tx, which the node serves until the L2 block of the tx is finalized. The observer reads each new broadcast tx while the node holds it and keeps one row per SIPA and token in an S3 object, together with its scan cursors. A broadcast that finalizes during an observer outage longer than that window is not counted. The resolver still reports it as broadcast. A broadcast tx the node does not hold yet is read again on the next run while its block is unproven.

Anyone can call the broadcaster, so the observer opens a row only for a sweep of a SIPA of a manifest entry. Entries can share a broadcaster, so the observer scans each broadcaster once and attributes a sweep to the entry whose `sipaFactory` reports the SIPA as blessed. For a deploy-and-sweep batch, the deploy call must target the factory of an entry, and that factory must predict the swept address from the deploy arguments. A sweep whose token has no code can never execute and is ignored. Any other sweep is logged and ignored. A sweep broadcast with the `Balance` condition, before the SIPA is funded, opens a row that waits: it is neither open nor unswept until the SIPA holds a balance, and its age counts from the first run that saw the balance.

On every run the observer reads the balance of each open row. A balance of zero closes a funded row. A SIPA reverts a sweep whose balance is at or below its deposit fee, so the observer reads the fee when it opens the row, and a row at or below the fee counts as dust, not as unswept. A later top-up makes it unswept without a new broadcast. A row with a sweepable balance stays until the sweep executes. A row that waits for funding or holds only dust is dropped after `OXIDE_L1_OBSERVER_SIPA_ROW_TTL_SECONDS` and logged with its SIPA and token. A balance read that fails keeps the row, counts as a failure of its label, and leaves the label without sweep metrics on that run, so its alarm keeps its state. A missing object is an empty state. An object with another schema version fails the check. An entry without `l2Broadcaster` is logged and skipped.

## Configuration

The Lambda reads `OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID` from AWS Secrets Manager. It reads `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL` on each invocation. `OXIDE_L1_OBSERVER_STATE_PARAMETER` identifies its runtime SSM state. `OXIDE_L1_OBSERVER_VERSION` identifies the deployed image in telemetry. `OXIDE_L1_OBSERVER_VERSIONS_PARAMETER_PREFIX` is the SSM prefix of the per-label runtime documents, for example `/oxide/dev/versions`. `OXIDE_L1_OBSERVER_WITHDRAWAL_LOOKBACK_BLOCKS` (default 20000, about 8 days at 36 s per block) and `OXIDE_L1_OBSERVER_WITHDRAWAL_STUCK_AFTER_SECONDS` (default 7200) bound the withdrawal check. `OXIDE_L1_OBSERVER_SIPA_STATE_BUCKET` names the S3 bucket of the SIPA sweep state, and `OXIDE_L1_OBSERVER_SIPA_STATE_KEY` (default `l1-observer/sipa-sweeps.json`) its object key. `OXIDE_L1_OBSERVER_SIPA_STUCK_AFTER_SECONDS` (default 3600) and `OXIDE_L1_OBSERVER_SIPA_ROW_TTL_SECONDS` (default 1209600) bound the SIPA sweep check.
