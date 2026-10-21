# @oxide/probes

Scheduled jobs that run a real zk.money flow on an environment with our own account and funds. A probe finds systemic failures in flows where only the user's browser has the data. `infra/probes` runs each probe as a scheduled Fargate task: `node probes/dest/main.js <probe>`.

## Metrics

The runner records these through `@oxide/telemetry` and the environment's OTel collector, then flushes before the process exits:

- `oxide.probe.success{oxide.probe.name}`: 1 when the run passed or skipped, 0 when it failed or passed `OXIDE_PROBE_TIMEOUT_SECONDS`.
- `oxide.probe.step.duration{oxide.probe.name, oxide.probe.step_name}`: the duration of each successful step, in seconds.
- `oxide.probe.last_run{oxide.probe.name}`: the Unix time at which the run ended.

`infra/probes` sets a failure alarm and a missing-data alarm on `oxide.probe.success` for each probe.

## refund_dry_run

For each portal of the manifest label `OXIDE_PROBE_REFUND_LABEL` (default `v5`) that is frozen, the probe builds a frozen-notes, a frozen-deposit and an unprocessed-deposit refund of the probe account with the `oxide-client` builders. It gets the TEE signatures and simulates each portal refund with `eth_call`. It sends no transaction. While no portal is frozen, the run is a skip.

It reads `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL`, `OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX` (for the Aztec node URL of each rollup), `L1_RPC_URL`, `AZTEC_NODE_API_KEY` and `OXIDE_PROBE_REFUND_ACCOUNT`, the JSON value of the secret `oxide/<env>/probes/refund-dry-run-account`.

Seed the probe account on each portal of the label before the freeze, with `yarn-project/scripts` configured for that portal:

1. Create the account (`deploy:create-l2-account probe`) and give it a note on the portal (for example `ops:transfer <alias> probe <amount>`).
2. Well before the freeze, so that a proven block includes it: `ops:seed-refund-probe probe frozen-deposit <amount> probe-account.json`.
3. Just before the freeze: `ops:seed-refund-probe probe unprocessed-deposit <amount> probe-account.json`.
4. `aws secretsmanager put-secret-value --secret-id oxide/<env>/probes/refund-dry-run-account --secret-string file://probe-account.json`.
