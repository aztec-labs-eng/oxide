import type { CompiledCircuit } from '@aztec/noir-noir_js';

// TODO: We'll need to copy this in.
import ResolverCircuitJson from '../../../../noir-projects/resolver_circuit/target/resolver_circuit.json' with { type: 'json' };

export const ResolverCircuit = ResolverCircuitJson as unknown as CompiledCircuit;
