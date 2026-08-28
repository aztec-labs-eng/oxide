import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { encodeL1OperationCalldata } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { encodeWithdrawalPayload } from '@oxide/oxide-lib/withdrawal_payload.js';

/** Matches aztec.nr `view_notes`' per-call cap */
const MAX_NOTES_PER_PAGE = 10;

/**
 * Register the SIPABroadcaster with the wallet's PXE and return a handle to it.
 */
export async function registerSipaBroadcaster(
  node: AztecNode,
  wallet: Wallet,
  broadcaster: AztecAddress,
): Promise<SIPABroadcasterContract> {
  const instance = await node.getContract(broadcaster);
  if (!instance) {
    throw new Error(`SIPABroadcaster instance not found at ${broadcaster.toString()}`);
  }
  await wallet.registerContract(instance, SIPABroadcasterContract.artifact);
  return SIPABroadcasterContract.at(broadcaster, wallet);
}

/**
 * Publish an L1 operation for relayers to execute through the OperationExecutor: `target` is called with
 * `calldata` and the execution must pay out in `payoutToken`. Dispatches to the smallest broadcast size
 * tier the calldata fits (up to 128 KiB). The payload rides as public call arguments, so it is only
 * recoverable while the node holds the tx (until finalization).
 */
export function broadcastL1Operation(
  broadcaster: SIPABroadcasterContract,
  target: EthAddress,
  payoutToken: EthAddress,
  calldata: Buffer,
): ContractFunctionInteraction {
  const { tier, bytesLen, fields } = encodeL1OperationCalldata(calldata);
  return broadcaster.methods[tier.method](target, payoutToken, bytesLen, fields);
}

/**
 * Publish future withdrawal payload bytes through the smallest fixed SIPABroadcaster tier.
 *
 * The current withdrawal message does not consume this broadcast.
 */
export function broadcastWithdrawalPayload(
  broadcaster: SIPABroadcasterContract,
  contentHash: Fr,
  payloadType: number,
  payload: Buffer,
): ContractFunctionInteraction {
  const encoded = encodeWithdrawalPayload(payload, payloadType);
  return broadcaster.methods[encoded.tier.method](contentHash, encoded.payloadType, encoded.bytesLen, encoded.fields);
}

/** A recipient's decoded `SIPANote`: the shared-secret salt plus the SIPA's `resweepable` flag. */
export interface SipaNote {
  sharedSecretSalt: Fr;
  resweepable: boolean;
}

/** Page `recipient`'s SIPA notes off the broadcaster. */
export async function fetchSipaNotes(
  broadcaster: SIPABroadcasterContract,
  recipient: AztecAddress,
): Promise<SipaNote[]> {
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
