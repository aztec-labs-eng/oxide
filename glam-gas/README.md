# glam-gas

Measure what Glamsterdam (Amsterdam rule set) does to the gas of Oxide L1 operations. Results: `REPORT.md`, `grid.md`, `constants.md`, `calibration.md`.

## Rerun one cell

1. Create the code-point worktree next to this one, detached at its SHA, and build it with its pinned toolchain:

   ```sh
   git worktree add --detach ../oxide-glam-main e68a0a42
   (cd ../oxide-glam-main && PATH=$HOME/.aztec/versions/5.2.0/bin:$PATH ./bootstrap.sh)
   ```

2. Put official Foundry v1.8.5 in `../glam-gas-tools/foundry-v1.8.5/bin` (from the GitHub release, check the sha256).

3. Run one suite on one rule set:

   ```sh
   glam-gas/run_suite.sh main amsterdam src/e2e_registration_relayer_submission.test.ts 1
   ```

   The arguments are: code point (`main`, `next`, `v6`, `fp`), rule set (`osaka`, `amsterdam`), jest path pattern, and run index.

4. Turn the raw records into rows and the grid:

   ```sh
   node glam-gas/abi_map.mjs ../oxide-glam-main glam-gas/results/abi/main.json
   python3 -I glam-gas/extract.py main
   python3 -I glam-gas/grid.py
   ```

## How it works

- `bin/anvil` is the anvil that the suites start (`run_suite.sh` sets `ANVIL_BIN`). It forces `--hardfork $GLAM_HARDFORK`. It runs anvil 1.8.5 in fork mode against a hidden local base anvil, because anvil applies the Amsterdam gas schedule only in fork mode (see `calibration.md`).
- The shim starts `recorder.py`, which follows the chain and writes one line per mined tx: receipt, call trace, and storage diff (new slots, rewritten slots, cleared slots, new accounts, code bytes). The shim stops anvil only after the recorder has read every block.
- For the resolver suites, `call_proxy.py` sits in front of anvil and measures each `resolve` / `resolveWithProof` view call with `eth_estimateGas`.
- The code points stay unmodified. The recorder patch is empty: all measurement code is in this folder. So it is the same at every code point.
- `label.py` names each tx with the code point's own ABIs (`abi_map.mjs`). `rows.py` maps names to grid rows, with one rule list for every code point.
- `queue.sh <jobs>` runs jobs one at a time and skips jobs that already passed.

## Calibration tools

- `probe_anvil.sh <foundry-bin> <osaka|amsterdam> [port]`: probe receipts on local anvil.
- `estimate_probe.py <rpc> <block> <label> <cast> bisect`: exact probe gas on any RPC, read-only.
- `sepolia_receipts.py <address> <label>`: public tx history from Blockscout.
- `replay_sepolia.py <foundry-bin> <rpc> <tx> <osaka|amsterdam>`: replay one real Sepolia tx on a local fork under either rule set. Nothing goes to Sepolia.
