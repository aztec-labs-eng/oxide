# Deploy Oxide: bridge, channel, relayer and full entry

## Purpose and scope

Use this runbook for a new deployment in an existing environment. The coordinated [Deploy Oxide workflow](../../.github/workflows/deploy-oxide.yml) deploys the bridge and fleet, optionally a channel, and for a full entry the accounts, name-core and resolver operator. Relayers have [separate deploy](../../.github/workflows/relayer-deploy.yml) and [activation](../../.github/workflows/relayer-activate.yml) workflows. This procedure does not migrate existing catalog, Terraform or public manifest state.

## Inputs and prerequisites

- Choose `environment`, `unit_tag`, `deployment_type` (`oxide-bridge` or `oxide-full`), publication (`plan`, `entry` or `manifest`) and version bump. `channel=true` adds a channel to a bridge; full deployments always require one. Record any unit ID overrides before the run. A deployment ID stays with its bridge and channel once published.
- Check the environment profile, bridge seed and, for a full entry, name-core seed in `environments/`. The bridge seed selects a rollup version. The environment's Registry and the selected Aztec node must agree on that L2.
- Confirm the GitHub environment has its deployment role and region, the root infrastructure and shared parameters are applied, the operations funder is funded, and the appropriate secret containers are seeded. The workflow performs the detailed receipt, code and node checks.
- Decide which relayer ID and pinned Portal will serve each L2. A relayer ID has one host, signer and state volume; more than one ID may serve the same L2. Current activation enables `fpc-funding` on every activated ID, so IDs pinned to the same Portal may duplicate funding attempts. The host flow does not enable `epoch-proofs`.

## Procedure

1. Run **Deploy Oxide** with `deployment_type=oxide-bridge`, `channel=true` and `publication=manifest` for the first Portal on the L2. The workflow deploys the bridge, fleet and channel, composes the entry, passes the protected entry review gate, then publishes it. `plan` deploys units and checks the entry but stops before entry publication; `entry` publishes its catalog revision without writing public manifest files.
2. Check `https://<profile-domain>/v<major>/<environment>/bridges/current.json` and `https://<profile-domain>/v<major>/<environment>/bridges/releases.json`. A bridge with a channel also appears in `https://<profile-domain>/v<major>/<environment>/releases.json` under its deployment ID. This environment list is the relayer's input; it has no `current.json`. A bridge without a channel appears only in the two `bridges/` files.
3. Run **Deploy relayer** with a stable `relayer_id`, `major_version` and a Portal already in the environment releases list. Review the selected entries and policy. The deploy checks the pinned entry's rollup version against the selected node, builds and deploys the image with submission disabled, starts discovery, and publishes a deployed receipt. Check that each selected Portal has a `deployment worker started` log line.
4. Run **Activate relayer submission** for that ID. It reads the pin from the deployed receipt, checks the signer and discovery, enables submission and publishes a verified receipt. Supply `operation_id` when an executed-operation receipt is required as the activation check. Record the verified receipt and its `servedPortals` snapshot. Publish and activate another relayer ID for each additional L2 that needs service.
5. Run **Deploy Oxide** with `deployment_type=oxide-full`, the required channel and name-unit IDs, and `publication=manifest`. The full-entry smoke always checks registration, the operator and CCIP. If a verified relayer's current releases list and policy select this Portal, it also funds a SIPA and verifies a sweep through the entry's channel executor. If the Portal is absent from that relayer's verified snapshot, the smoke waits one five-minute refresh period before funding. Without a serving relayer, the deposit step is skipped and the catalog entry records `funded-deposit-smoke-skipped`. Public manifests omit entry warnings.
6. Check `https://<profile-domain>/v<major>/<environment>/namesystems/releases.json` and its `current.json` for the full entry. It also appears in the environment `releases.json` under the deployment ID. A later run with the same unit IDs and an eligible relayer reruns a previously skipped deposit smoke, publishes a new entry revision and clears the catalog warning.

## Verification

- Review the workflow's entry plan digest and JSON before the protected publication gate. The compose artifact includes the entry, `serving-relayer.json` and smoke evidence when fresh smoke ran.
- Confirm the category release has a `vX.Y.Z` label, while the environment release uses the deployment ID. The same Portal cannot be published under another deployment ID. Public files use schema v4 and are served without caching.
- For a full entry, inspect `fundedDeposit.status`. `passed` includes the relayer ref as a note and on-chain sweep evidence; `skipped` includes a reason and the entry warning. A failing smoke step stops publication.
- Confirm relayer logs, cursor and health metrics, signer funds and the selected Portal's enclave route. The relayer refreshes the environment list every five minutes to add workers, but does not stop workers removed from it.

## Recovery and reruns

- An unpublished plan can be rerun with the same IDs. A review or smoke failure leaves the catalog entry and public files unchanged; inspect the workflow artifact before rerunning. Unit deployments may already have completed because `plan` is not a dry run.
- If a full entry published with a skipped deposit, publish and activate a serving relayer, then rerun the same full deployment. The composer keeps skipped evidence until a relayer actually selects the Portal; it upgrades it after a passing funded smoke.
- If one relayer worker exhausts bounded retries, restart that relayer process after fixing its enclave route. Manifest refresh alone will not restart that worker. A pinned worker startup failure stops the process.
- If a public manifest publish fails after an earlier file was written, rerun the publisher for the same entry. Each file is conditionally written and read back, but the category and environment files are not one transaction. Inspect both public paths before exposing the release to clients.
