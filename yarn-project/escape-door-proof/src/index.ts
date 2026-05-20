// Real proof generation for the frozen_notes_escape_door circuit, in-process.
//
// Pipeline:
//   1. `Noir.execute` (from `@aztec/noir-noir_js`) runs ACVM over the circuit and returns the fully
//      solved, gzipped WitnessStack (abiEncode + executeProgram + compressWitnessStack rolled into one).
//   2. `UltraHonkBackend.generateProof` (from `@aztec/bb.js`) ungzips the witness, runs the WASM
//      Barretenberg backend, and produces an UltraHonk proof.
//
// We pass `verifierTarget: 'evm-no-zk'` so the proof matches the flavour the deployed
// `FrozenNotesEscapeDoorVerifier.sol::HonkVerifier` accepts (`bb write_solidity_verifier --scheme
// ultra_honk --disable_zk` was used to generate that contract from the circuit's vk).
import { Barretenberg, UltraHonkBackend } from '@aztec/bb.js';
import { type InputMap, Noir } from '@aztec/noir-noir_js';

import { FrozenMessageEscapeDoorCircuit } from './frozen_message_escape_door/artifact.js';
import { buildFrozenMessageEscapeDoorNoirInput } from './frozen_message_escape_door/noir_input.js';
import type {
  FrozenMessageEscapeDoorProofInput,
  FrozenMessageEscapeDoorProofOptions,
} from './frozen_message_escape_door/types.js';
import { EscapeDoorCircuit } from './frozen_notes_escape_door/artifact.js';
import { buildNoirInput } from './frozen_notes_escape_door/noir_input.js';
import type { EscapeDoorProofInput, EscapeDoorProofOptions } from './frozen_notes_escape_door/types.js';
import { UnprocessedMessageEscapeDoorCircuit } from './unprocessed_message_escape_door/artifact.js';
import { buildUnprocessedMessageEscapeDoorNoirInput } from './unprocessed_message_escape_door/noir_input.js';
import type {
  UnprocessedMessageEscapeDoorProofInput,
  UnprocessedMessageEscapeDoorProofOptions,
} from './unprocessed_message_escape_door/types.js';

export { EscapeDoorCircuit } from './frozen_notes_escape_door/artifact.js';
export {
  EscapeDoorInputNote,
  type EscapeDoorProofInput,
  type EscapeDoorProofOptions,
} from './frozen_notes_escape_door/types.js';
export { FrozenMessageEscapeDoorCircuit } from './frozen_message_escape_door/artifact.js';
export type {
  FrozenMessageEscapeDoorProofInput,
  FrozenMessageEscapeDoorProofOptions,
} from './frozen_message_escape_door/types.js';
export { UnprocessedMessageEscapeDoorCircuit } from './unprocessed_message_escape_door/artifact.js';
export type {
  UnprocessedMessageEscapeDoorProofInput,
  UnprocessedMessageEscapeDoorProofOptions,
} from './unprocessed_message_escape_door/types.js';

/** Run the circuit and return the proof bytes the L1 portal passes to `FrozenNotesEscapeDoorVerifier.HonkVerifier.verify`. */
export async function generateFrozenNotesEscapeDoorProof(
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

/** Run the frozen-message-escape-door circuit and return the proof bytes the L1 portal passes to
 *  `FrozenMessageEscapeDoorVerifier.HonkVerifier.verify`. */
export async function generateFrozenMessageEscapeDoorProof(
  input: FrozenMessageEscapeDoorProofInput,
  options: FrozenMessageEscapeDoorProofOptions = {},
): Promise<Buffer> {
  const inputMap = buildFrozenMessageEscapeDoorNoirInput(input) as InputMap;
  const { witness } = await new Noir(FrozenMessageEscapeDoorCircuit).execute(inputMap);

  const barretenberg = await Barretenberg.initSingleton({ logger: options.logger?.verbose });
  const backend = new UltraHonkBackend(FrozenMessageEscapeDoorCircuit.bytecode, barretenberg);
  const { proof } = await backend.generateProof(witness, { verifierTarget: 'evm-no-zk' });
  return Buffer.from(proof);
}

/** Run the unprocessed-message-escape-door circuit and return the proof bytes the L1 portal passes
 *  to `UnprocessedMessageEscapeDoorVerifier.HonkVerifier.verify`. */
export async function generateUnprocessedMessageEscapeDoorProof(
  input: UnprocessedMessageEscapeDoorProofInput,
  options: UnprocessedMessageEscapeDoorProofOptions = {},
): Promise<Buffer> {
  const inputMap = buildUnprocessedMessageEscapeDoorNoirInput(input) as InputMap;
  const { witness } = await new Noir(UnprocessedMessageEscapeDoorCircuit).execute(inputMap);

  const barretenberg = await Barretenberg.initSingleton({ logger: options.logger?.verbose });
  const backend = new UltraHonkBackend(UnprocessedMessageEscapeDoorCircuit.bytecode, barretenberg);
  const { proof } = await backend.generateProof(witness, { verifierTarget: 'evm-no-zk' });
  return Buffer.from(proof);
}
