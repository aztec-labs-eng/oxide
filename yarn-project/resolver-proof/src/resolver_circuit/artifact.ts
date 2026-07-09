import type { CompiledCircuit } from '@aztec/noir-noir_js';

import { readFileSync } from 'node:fs';

// Pinned circuit (see noir-projects/resolver_circuit/repin.sh): the exact artifact the deployed Registry's
// verifier was emitted from, committed so proving keeps working across noir/bb toolchain upgrades.
import ResolverCircuitJson from '../../../../noir-projects/resolver_circuit/pinned/resolver_circuit.json' with { type: 'json' };

export const ResolverCircuit = ResolverCircuitJson as unknown as CompiledCircuit;

// Copied next to this module by the package build from noir-projects/resolver_circuit/pinned/vk — the same file
// the pinned on-chain verifier is emitted from, so prover and verifier cannot drift.
export const ResolverCircuitVk = new Uint8Array(readFileSync(new URL('./vk', import.meta.url)));
