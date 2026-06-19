import { Barretenberg, UltraHonkBackend } from '@aztec/bb.js';
import { type InputMap, Noir } from '@aztec/noir-noir_js';

import { ResolverCircuit } from './resolver_circuit/artifact.js';
import { buildResolutionNoirInput } from './resolver_circuit/noir_input.js';
import type { ResolutionProof, ResolutionProofInput, ResolutionProofOptions } from './resolver_circuit/types.js';

export { ResolverCircuit } from './resolver_circuit/artifact.js';
export type { ResolutionProof, ResolutionProofInput, ResolutionProofOptions } from './resolver_circuit/types.js';

export async function generateResolutionProof(
  input: ResolutionProofInput,
  options: ResolutionProofOptions = {},
): Promise<ResolutionProof> {
  const inputMap = buildResolutionNoirInput(input) as InputMap;
  const { witness } = await new Noir(ResolverCircuit).execute(inputMap);

  const barretenberg = await Barretenberg.initSingleton({ logger: options.logger });
  const backend = new UltraHonkBackend(ResolverCircuit.bytecode, barretenberg);
  // Must match the ZK Honk verifier emitted by l1-contracts/bootstrap.sh generate.
  const { proof, publicInputs } = await backend.generateProof(witness, { verifierTarget: 'evm' });
  return { proof: Buffer.from(proof), publicInputs: publicInputs as `0x${string}`[] };
}
