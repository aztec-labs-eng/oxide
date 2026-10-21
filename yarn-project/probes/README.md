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

These probes need a ClaimFPC to sponsor their L2 txs. This repository has no ClaimFPC artifact, so both probes skip with "ClaimFPC not configured" (`src/claim_fpc.ts`), and `infra/probes` does not deploy them. The package has their steps (`probe.ts`) and their config (`src/app_config.ts`), but no live code.

- `self_sipa_deposit` funds a fresh deposit SIPA of the probe account with the fee token, broadcasts the SIPA event and the sweep in one sponsored L2 tx, and waits for a relayer to sweep the SIPA.
- `sponsored_tx` sends one sponsored SIPA event from the probe account to itself.

To add the live code:

1. Get a ClaimFPC artifact for the Aztec release that this repository pins, and a builder that sends calls in one tx through the ClaimFPC `sponsor` entrypoint. Replace `claimFpcNotConfigured` with loaders that use them.
2. In the `fund` step of `self_sipa_deposit`, log the SIPA address and the shared secret salt before the transfer. Without them, a failure after the transfer strands the funds.

To enable them on an environment:

1. Set `claimFpcProbes` in `environments/profiles/<env>.json` to `{ "app_label": "<label>" }` and deploy. Use a production app label, not an internal test label. Enable `self_sipa_deposit` only where a submitting relayer serves the label: without one, no sweep occurs and the probe fails each hour.
2. Seed `oxide/<env>/probes/account` (`OXIDE_PROBE_ACCOUNT`, the JSON `{ secret, salt }` of a passkey test account with a ClaimFPC subscription) and `oxide/<env>/probes/l1-funder-key` (`OXIDE_PROBE_L1_FUNDER_KEY`, an L1 key with the fee token and ETH; it is also the SIPA recovery account).
