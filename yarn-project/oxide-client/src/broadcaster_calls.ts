// The SIPABroadcaster interactions that need no generated bindings. They are typed against structural
// slices of the contract interface, so clients that do not load `@oxide/noir-contracts.js` can call
// them with their own bindings.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';

import { packBytesToFields } from '@oxide/oxide-lib/field_bytes.js';
import {
  type BroadcastL1Operation,
  type L1OperationBroadcaster,
  SIPA_BROADCAST_CALLDATA_FIELDS,
  type SipaBroadcaster,
  encodeL1OperationCalldata,
  encodeL1OperationReadiness,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import type { Hex } from 'viem';

/** Matches aztec.nr `view_notes`' per-call cap */
const MAX_NOTES_PER_PAGE = 10;

/**
 * Publish an L1 operation for relayers to execute through the OperationExecutor: `target` is called with
 * `calldata` and the execution must pay out in `payoutToken`, once the operation's readiness condition
 * fires. Dispatches to the smallest broadcast size tier the calldata fits (up to 128 KiB). The payload
 * rides as public call arguments, so it is only recoverable while the node holds the tx (until finalization).
 */
export function broadcastL1Operation(
  broadcaster: L1OperationBroadcaster,
  operation: BroadcastL1Operation,
): ContractFunctionInteraction {
  const { tier, bytesLen, fields } = encodeL1OperationCalldata(operation.calldata);
  const readiness = encodeL1OperationReadiness(operation.readiness);
  return broadcaster.methods[tier.method](
    operation.target,
    operation.payoutToken,
    bytesLen,
    fields,
    readiness.kind,
    readiness.token,
    readiness.account,
  );
}

/** The `SIPANote` a `broadcast_sipa` delivers: what the recipient re-derives the SIPA address from. */
export interface SipaNoteArgs {
  recipient: AztecAddress;
  sharedSecretSalt: Fr;
  resweepable: boolean;
  /** `keccak256(intentData)`, the word the SIPA address commits to; carried as two big-endian u128 limbs. */
  intentHash: Hex;
}

/**
 * Publish a funded SIPA: the recipient's `SIPANote` plus the L1 operation that sweeps it, which relayers
 * discover and execute exactly like a {@link broadcastL1Operation} broadcast. The calldata must fit the 2k
 * tier; a deposit bundle uses less than half of it.
 */
export function broadcastSipa(
  broadcaster: SipaBroadcaster,
  note: SipaNoteArgs,
  operation: BroadcastL1Operation,
): ContractFunctionInteraction {
  const fields = packBytesToFields(operation.calldata, SIPA_BROADCAST_CALLDATA_FIELDS);
  const intentHash = BigInt(note.intentHash);
  const readiness = encodeL1OperationReadiness(operation.readiness);
  return broadcaster.methods.broadcast_sipa(
    note.recipient,
    note.sharedSecretSalt,
    note.resweepable,
    intentHash >> 128n,
    intentHash & ((1n << 128n) - 1n),
    operation.target,
    operation.payoutToken,
    operation.calldata.length,
    fields,
    readiness.kind,
    readiness.token,
    readiness.account,
  );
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
