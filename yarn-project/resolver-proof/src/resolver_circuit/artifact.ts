import type { CompiledCircuit } from '@aztec/noir-noir_js';

import ResolverCircuitJson from '../../../../noir-projects/resolver_circuit/pinned/resolver_circuit.json' with { type: 'json' };

export const ResolverCircuit = ResolverCircuitJson as unknown as CompiledCircuit;
