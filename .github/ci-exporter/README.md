# CI metrics in Grafana

After each completed attempt of a CI workflow, `.github/workflows/ci-metrics-export.yml` reads that attempt from the GitHub API and sends OTLP log records to the shared collector `https://otel.aztec-labs.com`. The collector writes the records to the shared Loki, and the **Oxide CI** dashboard in `aztec-labs-eng/aztec-observability` reads them. `src/records.mjs` defines the fields.

The exporter has no dependencies and no Yarn workspace. It started as a copy of `packages/tooling/ci-exporter` in `aztec-labs-eng/obsidion-wallet`.

## Records

Each attempt sends one `ci.run` record, one `ci.job` record per job that got a runner, and one `ci.cache_usage` record. Query them with `{project="oxide", service_name="ci-exporter"} | json`. The labels follow the contract in `aztec-labs-eng/aztec-observability` (`docs/metric-labels.md`).

- The workflow exports the workflows that hold the checks of `ci-required.yml`, and `CI - Required` itself. When you add a workflow to `REQUIRED` in `ci-required.yml`, add its name to the workflow's trigger list.
- `CI - Required` waits for all required checks, so its `ci.run` record gives the verdict and the wall clock of a commit. A job that fails also fails `ci-required`, so failure panels leave that job out.
- The workflow does not export a run with the conclusion `skipped`.
- `runner_lost` is true when GitHub reported that the job's runner lost communication mid-job.
- `pr_draft` is the PR's draft state when the export ran.
- Run and job records are timestamped at the attempt's completion. A cache record is timestamped when the exporter read it.

Loki keeps 30 days and answers at most 32 days per query.

## Setup

1. Get the shared ingestion key from the `aztec-observability` maintainers. Store it as the repository secret `CI_OTEL_TOKEN`. Without it, the workflow warns and sends nothing.
2. Optional: set the repository variables `CI_OTEL_ENDPOINT` (default `https://otel.aztec-labs.com`) and `CI_OTEL_PROJECT` (default `oxide`).

## Re-sending

The exporter retries each failed request a few times. If the export still fails, run the workflow by hand with `run_id` and `run_attempt`. Set `dry_run` to print the records without sending them. All records share one Loki stream, and Loki refuses a record more than an hour older than the newest record in that stream. A re-send therefore works only for an attempt that completed less than an hour before the newest exported attempt.

## Tests

Run `node --test .github/ci-exporter/test/*.test.mjs`. The `deploy tooling tests` job of `ci-e2e.yml` runs the same command.
