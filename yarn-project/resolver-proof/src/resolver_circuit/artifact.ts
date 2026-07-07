import type { CompiledCircuit } from '@aztec/noir-noir_js';

import { readFileSync } from 'node:fs';

// TODO: We'll need to copy this in.
import ResolverCircuitJson from '../../../../noir-projects/resolver_circuit/target/resolver_circuit.json' with { type: 'json' };

export const ResolverCircuit = ResolverCircuitJson as unknown as CompiledCircuit;

// Copied next to this module by the package build from noir-projects/resolver_circuit/target/keys/vk — the same file
// the generated on-chain verifier is emitted from, so prover and verifier cannot drift within one bootstrapped tree.
export const ResolverCircuitVk = new Uint8Array(readFileSync(new URL('./vk', import.meta.url)));
