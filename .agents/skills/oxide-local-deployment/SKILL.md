---
name: oxide-local-deployment
description: Configure and run local Oxide deployments from copied production seeds or operator instructions, using a mainnet fork, fresh Aztec state, and Docker services. Use for local seed changes, startup, and smoke validation; not production deployment.
---

# Local Oxide deployment

Use the existing launcher and seed formats. Contract settings belong in seeds. Fork, timing, initial funding, and an optional prover path belong in the local environment file. Proof mode is controlled by the startup flag. Do not add a second profile format or edit production seeds.

## Prepare inputs

Work from the repository root. Read the operator's requested components and changes. Reuse existing local inputs when appropriate; do not overwrite them with production defaults.

For a new standard deployment, copy the complete production seed set into an ignored local folder. Run these commands only when their destinations do not exist:

```sh
mkdir -p environments/deployments/seeds/local
cp -R environments/deployments/seeds/v6-prod environments/deployments/seeds/local/default
cp yarn-project/end-to-end/src/local_deployment/.env.example yarn-project/end-to-end/src/local_deployment/.env.local
```

For another deployment, use another folder beneath environments/deployments/seeds/local/ and set `OXIDE_LOCAL_SEEDS_DIR` in .env.local. Symlinks to production seed folders are refused.

Apply operator changes only to this copy:

- Keep exactly one name-core seed and one forwarding-table seed.
- Forwarding-table rows select bridges. A row `dai` matches `dai.json`, `brg-dai.json`, or one `brg-dai-*.json` file. Keep exactly one matching bridge seed per row, with no unused bridge seeds.
- Every JSON file in `features/` selects a feature. Copying production selects all its feature seeds. To omit a feature, remove its local seed. An empty or absent features directory selects none.
- When removing a bridge, remove its forwarding-table row and every feature seed that requires it. The name-core fee token must retain a bridge.
- Keep external addresses and expected code hashes consistent with the selected mainnet fork. Do not replace mismatched hashes automatically.
- Copied rollup versions and account adoption metadata do not import production L2 state or identities. The launcher creates fresh accounts and rebinds bridges and features to the new local rollup.

Use .env.example as the runtime field reference. `OXIDE_LOCAL_FORK_RPC_ENV` names an existing environment variable, such as MAINNET_RPC; do not print its value or copy credentials into tracked files. CLI `--fork-block` overrides the environment setting. Funding amounts use whole fee-token units; fee juice uses whole fee-juice units.

Startup always uses mock proofs unless `up --enable-proofs` is requested. `OXIDE_LOCAL_PROOFS` no longer controls the mode. Real mode installs and validates the matching Linux AVM prover, or validates the executable set by `OXIDE_LOCAL_BB_BINARY`. The release has no published macOS AVM prover. Full Linux deployment with real proofs remains unvalidated. L1 remains chain ID 1 so mainnet deposit routing works. Default timing is one-second L1 blocks and eight-second Aztec slots.

## Validate and start

Use a bootstrapped checkout and the pinned toolchains. Requirements and lifecycle details are in [the launcher guide](../../../deployer/local/README.md). After changing launcher TypeScript, build only its workspace:

```sh
cd yarn-project
yarn workspace @oxide/end-to-end run build
cd ..
bash deployer/local/oxide.sh validate
bash deployer/local/oxide.sh status
bash deployer/local/oxide.sh up
```

`validate` checks seed schemas, bridge references, and local runtime values without contacting a chain. Resolve reported input errors before starting. Do not edit deployment code for ordinary seed changes.

Reuse a matching running deployment. Use `reset` only when the request authorizes a fresh fork or discarding existing local state. A stopped deployment cannot resume against a new fork. Reset removes generated deployment data and service volumes, but retains local seeds and .env.local.

The local runtime image uses the Docker engine's native x86-64 or ARM64 architecture. Startup rejects a cached image for another architecture. Rebuild without `--skip-build` when this happens. After changing the image or native dependencies, run `node deployer/local/test-images.mjs` to generate and verify a real resolver proof in the runtime image.

Networking is selected automatically for Docker Desktop and a local Linux Docker Engine. Containers receive an explicit host-gateway alias. Native Linux adds the local private Docker bridge as an RPC listener; host clients retain localhost URLs. Public, unspecified, and nonlocal bridge addresses are refused. Do not replace this check with a wildcard listener. Run `node deployer/local/test-network.mjs` after changing networking. It checks all four application services without touching an existing deployment.

Use `up --skip-build` only when existing Docker images contain the service code to run. Wait for launcher readiness, then run:

```sh
bash deployer/local/oxide.sh smoke
```

Use `bash deployer/local/oxide.sh build` to rebuild the runtime image without changing an existing deployment. It reuses the unpruned resolver builder and a stable runtime base. After Solidity edits, run `./l1-contracts/bootstrap.sh build`, then `(cd yarn-project && ./bootstrap.sh build --skip-install)`, then rebuild the image. This preserves the Forge cache and refreshes ABI and bytecode bindings without compiling Noir circuits. Circuit or verifier changes need their existing bootstrap and pin workflow. The operator must authorize a reset before discarding chain state. Do not present a contract rebuild as an update to an already running deployment.

The standard smoke requires the DAI bridge. It checks registration, real resolver proof verification, USDC-to-DAI deposit, a TEE transfer, and a relayed L1 withdrawal. Feature deployment verifies contracts and constructor-created contracts; it does not prove remote-chain settlement. Migration seeds retain their source L1 Portals; the fork does not contain the source rollup's private state. ClaimFPC is external and remains undeployed.

## Inspect and hand off

Generated files are in .context/local-deployment/: deployment.json and releases.json, client.env, accounts.json, inputs.json, service environment files, and per-project Etherplan plans, state, journals, logs, and timings. inputs.json records the selected seed snapshot and runtime settings. Do not print account secrets or service keys.

Report readiness, proof mode, selected bridges and features, smoke results, and any untested operation. Distinguish startup with existing images from time spent building images. Use `logs`, `status`, and Etherplan apply.log to diagnose the failed stage. Do not silently omit requested features or change expected external code hashes to make startup pass.
