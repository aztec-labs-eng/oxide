// Real proof generation for the frozen_notes_refund circuit, in-process.
//
// Pipeline:
//   1. `Noir.execute` (from `@aztec/noir-noir_js`) runs ACVM over the circuit and returns the fully
//      solved, gzipped WitnessStack (abiEncode + executeProgram + compressWitnessStack rolled into one).
//   2. `UltraHonkBackend.generateProof` (from `@aztec/bb.js`) ungzips the witness, runs the WASM
//      Barretenberg backend, and produces an UltraHonk proof.
//
// We pass `verifierTarget: 'evm-no-zk'` so the proof matches the flavour the deployed
// `FrozenNotesRefundVerifier.sol::HonkVerifier` accepts (`bb write_solidity_verifier --scheme
// ultra_honk --disable_zk` was used to generate that contract from the circuit's vk).
import { Barretenberg, UltraHonkBackend } from '@aztec/bb.js';
import { type InputMap, Noir } from '@aztec/noir-noir_js';

import { FrozenDepositRefundCircuit } from './frozen_deposit_refund/artifact.js';
import { buildFrozenDepositRefundNoirInput } from './frozen_deposit_refund/noir_input.js';
import type { FrozenDepositRefundProofInput, FrozenDepositRefundProofOptions } from './frozen_deposit_refund/types.js';
import { RefundCircuit } from './frozen_notes_refund/artifact.js';
import { buildNoirInput } from './frozen_notes_refund/noir_input.js';
import type { FrozenNotesRefundProofInput, FrozenNotesRefundProofOptions } from './frozen_notes_refund/types.js';
import { UnprocessedDepositRefundCircuit } from './unprocessed_deposit_refund/artifact.js';
import { buildUnprocessedDepositRefundNoirInput } from './unprocessed_deposit_refund/noir_input.js';
import type {
  UnprocessedDepositRefundProofInput,
  UnprocessedDepositRefundProofOptions,
} from './unprocessed_deposit_refund/types.js';

export { RefundCircuit } from './frozen_notes_refund/artifact.js';
export {
  RefundInputNote,
  type FrozenNotesRefundProofInput,
  type FrozenNotesRefundProofOptions,
} from './frozen_notes_refund/types.js';
export { FrozenDepositRefundCircuit } from './frozen_deposit_refund/artifact.js';
export type { FrozenDepositRefundProofInput, FrozenDepositRefundProofOptions } from './frozen_deposit_refund/types.js';
export { UnprocessedDepositRefundCircuit } from './unprocessed_deposit_refund/artifact.js';
export type {
  UnprocessedDepositRefundProofInput,
  UnprocessedDepositRefundProofOptions,
} from './unprocessed_deposit_refund/types.js';

/** Run the circuit and return the proof bytes the L1 portal passes to `FrozenNotesRefundVerifier.HonkVerifier.verify`. */
export async function generateFrozenNotesRefundProof(
  input: FrozenNotesRefundProofInput,
  options: FrozenNotesRefundProofOptions = {},
): Promise<Buffer> {
  const inputMap = buildNoirInput(input) as InputMap;
  const { witness } = await new Noir(RefundCircuit).execute(inputMap);

  const barretenberg = await Barretenberg.initSingleton({ logger: options.logger?.verbose });
  const backend = new UltraHonkBackend(RefundCircuit.bytecode, barretenberg);
  const { proof } = await backend.generateProof(witness, { verifierTarget: 'evm-no-zk' });
  // `proof` is a flat Uint8Array of 32-byte field elements with no public inputs prepended; the L1 portal
  // passes this straight into `HonkVerifier.verify(bytes _proof, bytes32[] _publicInputs)` and rebuilds
  // the publicInputs vector from its own arguments.
  return Buffer.from(proof);
}

/** Run the frozen-deposit-refund circuit and return the proof bytes the L1 portal passes to
 *  `FrozenDepositRefundVerifier.HonkVerifier.verify`. */
export async function generateFrozenDepositRefundProof(
  input: FrozenDepositRefundProofInput,
  options: FrozenDepositRefundProofOptions = {},
): Promise<Buffer> {
  const inputMap = buildFrozenDepositRefundNoirInput(input) as InputMap;
  const { witness } = await new Noir(FrozenDepositRefundCircuit).execute(inputMap);

  const barretenberg = await Barretenberg.initSingleton({ logger: options.logger?.verbose });
  const backend = new UltraHonkBackend(FrozenDepositRefundCircuit.bytecode, barretenberg);
  const { proof } = await backend.generateProof(witness, { verifierTarget: 'evm-no-zk' });
  return Buffer.from(proof);
}

/** Run the unprocessed-deposit-refund circuit and return the proof bytes the L1 portal passes
 *  to `UnprocessedDepositRefundVerifier.HonkVerifier.verify`. */
export async function generateUnprocessedDepositRefundProof(
  input: UnprocessedDepositRefundProofInput,
  options: UnprocessedDepositRefundProofOptions = {},
): Promise<Buffer> {
  const inputMap = buildUnprocessedDepositRefundNoirInput(input) as InputMap;
  const { witness } = await new Noir(UnprocessedDepositRefundCircuit).execute(inputMap);

  const barretenberg = await Barretenberg.initSingleton({ logger: options.logger?.verbose });
  const backend = new UltraHonkBackend(UnprocessedDepositRefundCircuit.bytecode, barretenberg);
  const { proof } = await backend.generateProof(witness, { verifierTarget: 'evm-no-zk' });
  return Buffer.from(proof);
}
