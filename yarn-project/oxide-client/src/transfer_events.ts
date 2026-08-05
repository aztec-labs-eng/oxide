import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { PrivateEventFilter, Wallet } from '@aztec/aztec.js/wallet';
import type { InTx } from '@aztec/stdlib/tx';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { type DecodedTransferMeta, decodeTransferMeta } from '@oxide/oxide-lib/transfer_meta.js';

/** The Transfer event as ABI-decoded by `getPrivateEvents`. */
type TransferEventPayload = {
  from: AztecAddress;
  to: AztecAddress;
  amount: bigint;
  meta: bigint[];
};

/** A decoded incoming Transfer event. */
export interface IncomingTransfer {
  from: AztecAddress;
  to: AztecAddress;
  amount: bigint;
  /** The raw 7-field meta blob. */
  metaFields: Fr[];
  /** Parsed meta; absent when the sender attached none (or an unknown format version). */
  meta?: DecodedTransferMeta;
  /** Tx and block the event was emitted in. */
  tx: InTx;
}

/**
 * Fetches Transfer events delivered to `scopes` and decodes their meta blobs. Meta is sender-asserted: it is a
 * label, not payment proof; the verifiable fact is the note itself.
 */
export async function getIncomingTransfers(
  wallet: Wallet,
  contractAddress: AztecAddress,
  scopes: AztecAddress[],
  filter: Omit<PrivateEventFilter, 'contractAddress' | 'scopes'> = {},
): Promise<IncomingTransfer[]> {
  const events = await wallet.getPrivateEvents<TransferEventPayload>(OxideTokenContract.events.Transfer, {
    ...filter,
    contractAddress,
    scopes,
  });
  return events.map(({ event, metadata }) => {
    const metaFields = event.meta.map(f => new Fr(f));
    return {
      from: event.from,
      to: event.to,
      amount: event.amount,
      metaFields,
      meta: decodeTransferMeta(metaFields),
      tx: metadata,
    };
  });
}
