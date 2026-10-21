# @oxide/probes

Scheduled jobs that run a real zk.money flow on an environment with our own account and funds. A probe finds systemic failures in flows where only the user's browser has the data. `infra/probes` runs each probe as a scheduled Fargate task: `node probes/dest/main.js <probe>`.

## Metrics

The runner records these through `@oxide/telemetry` and the environment's OTel collector, then flushes before the process exits:

- `oxide.probe.success{oxide.probe.name}`: 1 when the run passed, 0 when it failed or passed `OXIDE_PROBE_TIMEOUT_SECONDS`. A skip records no value.
- `oxide.probe.step.duration{oxide.probe.name, oxide.probe.step_name}`: the duration of each successful step, in seconds.
- `oxide.probe.last_run{oxide.probe.name}`: the Unix time at which the run ended, also for a skip.

`infra/probes` sets a failure alarm on `oxide.probe.success` and a missing-data alarm on `oxide.probe.last_run` for each probe.

## refund_dry_run

For each portal of the manifest label `OXIDE_PROBE_REFUND_LABEL` (`infra/probes` sets it, default `v5`) that is frozen, the probe builds a frozen-notes, a frozen-deposit and an unprocessed-deposit refund of the probe account with the `oxide-client` builders. It gets the TEE signatures and simulates each portal refund with `eth_call`. It sends no transaction. While no portal is frozen, the run is a skip.

It reads `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL`, `OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX` (for the Aztec node URL of each rollup: `l2/<rollup>/L2_AZTEC_NODE_URL`, else `AZTEC_NODE_URL`), `L1_RPC_URL`, `AZTEC_NODE_API_KEY` and `OXIDE_PROBE_REFUND_ACCOUNT`, the JSON value of the secret `oxide/<env>/probes/refund-dry-run-account`.

The unprocessed-deposit refund applies to a deposit that the old rollup did not process. That window starts when the rollup stops being canonical and ends when someone calls `freeze()`, which anyone can do.

Seed the probe account on each portal of the label before the freeze, with `yarn-project/scripts` configured for that portal:

1. Create the account (`deploy:create-l2-account probe`). Write `probe-account.json` as `{"secret", "salt", "l1Recipient", "sender", "deposits": []}`, with the secret and salt of the probe account and `sender` the L2 address of the alias that sends the note in step 2. Then put it in the secret (step 5), so that the task can start. Before the freeze, the probe skips before it reads the deposits.
2. Give the probe a note on the portal from `sender`: `ops:transfer <sender-alias> probe <amount>`. The probe registers `sender` to find this note.
3. Well before the freeze, so that a proven block includes it: `ops:seed-refund-probe probe frozen-deposit <amount> probe-account.json`.
4. Just before the freeze: `ops:seed-refund-probe probe unprocessed-deposit <amount> probe-account.json`.
5. After each change to the file (a `pending` deposit is one that the script did not confirm; the probe ignores it): `aws secretsmanager put-secret-value --secret-id oxide/<env>/probes/refund-dry-run-account --secret-string file://probe-account.json`.

A deposit kind that has no seed on a portal is a logged skip of that refund, not a failure.

## self_sipa_deposit and sponsored_tx

Both use the app deployment of `OXIDE_PROBE_LABEL` and its fee-token bridge. The bridge's `fpcBeneficiary` is the ClaimFPC. `self_sipa_deposit` derives a fresh deposit SIPA of the probe account, and sends it the sweep tip and beneficiary fee of the forwarding-table row plus `OXIDE_PROBE_SIPA_BRIDGED_AMOUNT` (default 1 base unit) of the fee token from the funder. Then it broadcasts the SIPA event and sweep in one ClaimFPC-sponsored L2 tx, and waits `OXIDE_PROBE_SWEEP_TIMEOUT_SECONDS` (default 1200) for a `Sweep`. It does not claim the deposit: the token consumes a deposit only in a TEE-signed spend, which also needs a fee payer. `sponsored_tx` sends one sponsored SIPA event from the probe account to itself.

Both probes skip until this repository has a ClaimFPC artifact and sponsored-tx builder for its pinned Aztec release (see `src/claim_fpc.ts`). Until then, `infra/probes` does not deploy them. To enable them on an environment:

1. Add `-var 'claim_fpc_probes={app_label="<label>"}'` to the plan in `deployer/bash/probes/deploy_probes.sh` for that environment, and deploy. Use a production app label, not an internal test label.
2. Seed `oxide/<env>/probes/account` (`OXIDE_PROBE_ACCOUNT`, the JSON `{ secret, salt }` of a passkey test account with a ClaimFPC subscription) and `oxide/<env>/probes/l1-funder-key` (`OXIDE_PROBE_L1_FUNDER_KEY`, an L1 key with the fee token and ETH; it is also the SIPA recovery account).
