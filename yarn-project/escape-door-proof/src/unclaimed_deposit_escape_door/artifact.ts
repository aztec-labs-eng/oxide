// Statically bundled artifact for the unclaimed_deposit_escape_door circuit.
// The compiled JSON is produced by `noir-projects/bootstrap.sh unclaimed_deposit_escape_door`; if the
// circuit changes, that script must be re-run before rebuilding this package.
import type { CompiledCircuit } from '@aztec/noir-noir_js';

import UnclaimedDepositExitCircuitJson from '../../../../noir-projects/unclaimed_deposit_escape_door/target/unclaimed_deposit_escape_door.json' with { type: 'json' };

export const UnclaimedDepositExitCircuit = UnclaimedDepositExitCircuitJson as unknown as CompiledCircuit;
