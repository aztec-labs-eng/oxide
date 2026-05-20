// Statically bundled artifact for the frozen_message_escape_door circuit.
// The compiled JSON is produced by `noir-projects/bootstrap.sh frozen_message_escape_door`; if the
// circuit changes, that script must be re-run before rebuilding this package.
import type { CompiledCircuit } from '@aztec/noir-noir_js';

import FrozenMessageEscapeDoorCircuitJson from '../../../../noir-projects/frozen_message_escape_door/target/frozen_message_escape_door.json' with { type: 'json' };

export const FrozenMessageEscapeDoorCircuit = FrozenMessageEscapeDoorCircuitJson as unknown as CompiledCircuit;
