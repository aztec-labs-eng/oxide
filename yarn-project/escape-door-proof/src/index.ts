// Real proof generation for the asserted_token_escape_door circuit, in-process.
//
// Pipeline:
//   1. `Noir.execute` (from `@aztec/noir-noir_js`) runs ACVM over the circuit and returns the fully
//      solved, gzipped WitnessStack (abiEncode + executeProgram + compressWitnessStack rolled into one).
//   2. `UltraHonkBackend.generateProof` (from `@aztec/bb.js`) ungzips the witness, runs the WASM
//      Barretenberg backend, and produces an UltraHonk proof.
//
// We pass `verifierTarget: 'evm-no-zk'` so the proof matches the flavour the deployed
// `EscapeDoorVerifier.sol::HonkVerifier` accepts (`bb write_solidity_verifier --scheme ultra_honk
// --disable_zk` was used to generate that contract from the circuit's vk).
import { Barretenberg, UltraHonkBackend } from '@aztec/bb.js';
import { type InputMap, Noir } from '@aztec/noir-noir_js';

import { EscapeDoorCircuit } from './artifact.js';
import { buildNoirInput } from './noir_input.js';
import type { EscapeDoorProofInput, EscapeDoorProofOptions } from './types.js';

export { EscapeDoorCircuit } from './artifact.js';
export { EscapeDoorInputNote, type EscapeDoorProofInput, type EscapeDoorProofOptions } from './types.js';

/** Run the circuit and return the proof bytes the L1 portal passes to `EscapeDoorVerifier.HonkVerifier.verify`. */
export async function generateEscapeDoorProof(
  input: EscapeDoorProofInput,
  options: EscapeDoorProofOptions = {},
): Promise<Buffer> {
  const inputMap = buildNoirInput(input) as InputMap;
  const { witness } = await new Noir(EscapeDoorCircuit).execute(inputMap);

  const barretenberg = await Barretenberg.initSingleton({ logger: options.logger?.verbose });
  const backend = new UltraHonkBackend(EscapeDoorCircuit.bytecode, barretenberg);
  const { proof } = await backend.generateProof(witness, { verifierTarget: 'evm-no-zk' });
  // `proof` is a flat Uint8Array of 32-byte field elements with no public inputs prepended; the L1 portal
  // passes this straight into `HonkVerifier.verify(bytes _proof, bytes32[] _publicInputs)` and rebuilds
  // the publicInputs vector from its own arguments.
  return Buffer.from(proof);
}
