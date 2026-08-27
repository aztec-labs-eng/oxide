// The SIPABroadcaster interactions that need no generated bindings. They are typed against structural
// slices of the contract interface, so clients that do not load `@oxide/noir-contracts.js` can call
// them with their own bindings. Registering the broadcaster, whose whole job is the artifact, stays in
// `broadcaster.ts` — which also asserts at compile time that the generated contract satisfies these
// structural types.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { type L1OperationBroadcaster, encodeL1OperationCalldata } from '@oxide/oxide-lib/l1_operation_calldata.js';

/** Matches aztec.nr `view_notes`' per-call cap */
const MAX_NOTES_PER_PAGE = 10;

/**
 * Publish an L1 operation for relayers to execute through the OperationExecutor: `target` is called with
 * `calldata` and the execution must pay out in `payoutToken`. Dispatches to the smallest broadcast size
 * tier the calldata fits (up to 128 KiB). The payload rides as public call arguments, so it is only
 * recoverable while the node holds the tx (until finalization).
 */
export function broadcastL1Operation(
  broadcaster: L1OperationBroadcaster,
  target: EthAddress,
  payoutToken: EthAddress,
  calldata: Buffer,
): ContractFunctionInteraction {
  const { tier, bytesLen, fields } = encodeL1OperationCalldata(calldata);
  return broadcaster.methods[tier.method](target, payoutToken, bytesLen, fields);
}

/** A recipient's decoded `SIPANote`: the shared-secret salt plus the SIPA's `resweepable` flag. */
export interface SipaNote {
  sharedSecretSalt: Fr;
  resweepable: boolean;
}

/** The slice of the SIPABroadcaster bindings that `fetchSipaNotes` uses; structural like {@link L1OperationBroadcaster}. */
export interface SipaNoteReader {
  methods: {
    [M in 'get_sipa_notes']: (recipient: AztecAddress, offset: number) => ContractFunctionInteraction;
  };
}

/** Page `recipient`'s SIPA notes off the broadcaster. */
export async function fetchSipaNotes(broadcaster: SipaNoteReader, recipient: AztecAddress): Promise<SipaNote[]> {
  const notes: SipaNote[] = [];
  for (let offset = 0; ; offset += MAX_NOTES_PER_PAGE) {
    const { result } = await broadcaster.methods.get_sipa_notes(recipient, offset).simulate({ from: recipient });
    const len = Number(result.len);
    for (let i = 0; i < len; i++) {
      const note = result.storage[i];
      const secret = note.shared_secret_salt;
      const resweepable = note.resweepable;
      notes.push({
        sharedSecretSalt: secret instanceof Fr ? secret : new Fr(BigInt(secret)),
        resweepable: resweepable instanceof Fr ? !resweepable.isZero() : Boolean(resweepable),
      });
    }
    if (len < MAX_NOTES_PER_PAGE) {
      break;
    }
  }
  return notes;
}
