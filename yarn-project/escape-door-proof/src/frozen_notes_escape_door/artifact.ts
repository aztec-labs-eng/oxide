// Statically bundled artifact for the frozen_notes_escape_door circuit.
// The compiled JSON is produced by `noir-projects/bootstrap.sh frozen_notes_escape_door`; if the circuit changes,
// that script must be re-run before rebuilding this package.
import type { CompiledCircuit } from '@aztec/noir-noir_js';

import EscapeDoorCircuitJson from '../../../../noir-projects/frozen_notes_escape_door/target/frozen_notes_escape_door.json' with { type: 'json' };

export const EscapeDoorCircuit = EscapeDoorCircuitJson as unknown as CompiledCircuit;
