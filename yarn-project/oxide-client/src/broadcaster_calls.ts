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
  type L1OperationPairBroadcaster,
  SIPA_BROADCAST_CALLDATA_FIELDS,
  type SipaBroadcaster,
  encodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { L1_OPERATION_CALLDATA_FIELDS_2K } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { type Hex, toHex } from 'viem';

/** Matches aztec.nr `view_notes`' per-call cap */
const MAX_NOTES_PER_PAGE = 10;

/**
 * Publish an L1 operation for relayers to execute through the OperationExecutor: `target` is called with
 * `calldata` and the execution must pay out in `payoutToken`, once the operation's condition
 * fires. Dispatches to the smallest broadcast size tier the calldata fits (up to 128 KiB). The payload
 * rides as public call arguments, so it is only recoverable while the node holds the tx (until finalization).
 */
export function broadcastL1Operation(
  broadcaster: L1OperationBroadcaster,
  operation: BroadcastL1Operation,
): ContractFunctionInteraction {
  const { tier, bytesLen, fields } = encodeL1OperationCalldata(operation.calldata);
  return broadcaster.methods[tier.method](
    operation.target,
    operation.payoutToken,
    bytesLen,
    fields,
    operation.condition,
  );
}

export function broadcastL1OperationPair(
  broadcaster: L1OperationPairBroadcaster,
  operations: readonly [BroadcastL1Operation, BroadcastL1Operation],
): ContractFunctionInteraction {
  if (operations.length !== 2) {
    throw new Error('A paired broadcast requires exactly two operations.');
  }
  const fields = operations.map(operation => packBytesToFields(operation.calldata, L1_OPERATION_CALLDATA_FIELDS_2K));
  return broadcaster.methods.broadcast_l1_operation_pair_2k(
    operations.map(operation => operation.target),
    operations.map(operation => operation.payoutToken),
    operations.map(operation => operation.calldata.length),
    fields,
    operations.map(operation => operation.condition),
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
 * discover and execute exactly like a {@link broadcastL1Operation} broadcast. The calldata must fit the 4k tier.
 */
export function broadcastSipa(
  broadcaster: SipaBroadcaster,
  note: SipaNoteArgs,
  operation: BroadcastL1Operation,
): ContractFunctionInteraction {
  const fields = packBytesToFields(operation.calldata, SIPA_BROADCAST_CALLDATA_FIELDS);
  const intentHash = BigInt(note.intentHash);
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
    operation.condition,
  );
}

export function broadcastLegacySipa(
  broadcaster: SipaBroadcaster,
  note: SipaNoteArgs,
  operation: BroadcastL1Operation,
): ContractFunctionInteraction {
  const fields = packBytesToFields(operation.calldata, SIPA_BROADCAST_CALLDATA_FIELDS);
  const intentHash = BigInt(note.intentHash);
  const call = broadcaster.methods.broadcast_sipa as unknown as (...args: unknown[]) => ContractFunctionInteraction;
  return call(
    note.recipient,
    note.sharedSecretSalt,
    note.resweepable,
    intentHash >> 128n,
    intentHash & ((1n << 128n) - 1n),
    operation.target,
    operation.payoutToken,
    operation.calldata.length,
    fields,
  );
}

export function broadcastLegacyL1Operation(
  broadcaster: L1OperationBroadcaster,
  operation: BroadcastL1Operation,
): ContractFunctionInteraction {
  const { tier, bytesLen, fields } = encodeL1OperationCalldata(operation.calldata);
  const call = broadcaster.methods[tier.method] as unknown as (...args: unknown[]) => ContractFunctionInteraction;
  return call(operation.target, operation.payoutToken, bytesLen, fields);
}

export interface SipaNote {
  sharedSecretSalt: Fr;
  resweepable: boolean;
  intentHash: Hex;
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
        intentHash: toHex((BigInt(note.intent_hash_hi.toString()) << 128n) | BigInt(note.intent_hash_lo.toString()), {
          size: 32,
        }),
      });
    }
    if (len < MAX_NOTES_PER_PAGE) {
      break;
    }
  }
  return notes;
}
