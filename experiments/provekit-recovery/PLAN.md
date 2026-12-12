# Implementation plan

## Final compatibility gate

The user requires wrapping the actual recovery proof. The plan is to inspect the documented Rust/Go pairing, reproduce the version failures, retain the same recovery statement and bounds, backport its frontend to the matched hiding protocol, test native and browser proofs, and wrap the browser proof with fresh development Groth16 keys. Factor repeated verifier arithmetic only with differential tests. Test all 28 fields against the actual outer verifier. Preserve the earlier measurements and report the cost of this compatible pipeline separately.

The actual browser proof wrapped successfully, and all 45 local wrapper checks passed. At the user's request, stop the optional full service latency run and finish the report. A second proof passed browser and native verification, but its saved-key HTTP wrapping was interrupted. Service latency and complete second-proof key reuse remain deferred until requested.

## Revised scope

The user removed the dual payment harness, requested an Ethproofs-library/Mavros comparison, then asked to close out the spike and defer further frontend optimization. Keep ProveKit gnark/Groth16 wrapping as the EVM path. Record the option to host wrapping workers alongside a public snapshot service.

Continue with the Mavros frontend and a recovery-circuit variant. Omit the dual-verifier payment harness at the user's request. The default ACIR lowering failures below do not rule out Mavros. First build the exact Mavros revision pinned by ProveKit, test its constrained curve/signature replacements, and compile a recovery variant to R1CS. Then test hiding proofs and pursue a proof-only wrapping service. Keep the earlier measurements and distinguish an incomplete recovery variant from the complete statement.

## Original plan

Track this isolated spike in [OX-2487](https://linear.app/aztec-labs/issue/OX-2487). Preserve the uncommitted [OX-2483 experiment](../gnark-recovery/README.md) and its results. OX-914 remains canceled. Do not change production code or deploy contracts.

1. Pin ProveKit and its dependencies. Inspect CPU WASM, hiding mode, supported ACIR operations, and recursive verification. Generate a small browser proof, verify it, and wrap it for Solidity. Test the unchanged refund artifact as an incomplete interoperability baseline. Save a reproducible failure if a required gate fails; do not weaken the statement or privacy mode to proceed.
2. If the gates pass, reuse the frozen-state and owner checks and add bounded creation-evidence validation in an isolated Noir circuit. Test both authorization modes against the existing enclave and Go fixtures, including protocol-limit evidence.
3. Build a local service and CLI that accept only a hiding proof and public claim. Pin circuit, key, protocol, layout, and registry. Verify returned wrappers locally. Add sequential CPU browser workers and a synthetic escrow that constructs the 28-field claim once for both real verifiers.
4. Run negative and differential tests, measure one-note costs, then assess capacities five and 20. Record hashes, tool versions, failures, and measurement limits. Physical-device acceptance requires five consecutive cached runs on each target with process memory profiling. Finish with a coverage map, shared trust analysis, recommendation, and Linear summary.
