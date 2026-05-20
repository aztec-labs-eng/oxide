// Statically bundled artifact for the unprocessed_message_escape_door circuit.
// The compiled JSON is produced by `noir-projects/bootstrap.sh unprocessed_message_escape_door`; if
// the circuit changes, that script must be re-run before rebuilding this package.
import type { CompiledCircuit } from '@aztec/noir-noir_js';

import UnprocessedMessageEscapeDoorCircuitJson from '../../../../noir-projects/unprocessed_message_escape_door/target/unprocessed_message_escape_door.json' with { type: 'json' };

export const UnprocessedMessageEscapeDoorCircuit =
  UnprocessedMessageEscapeDoorCircuitJson as unknown as CompiledCircuit;
