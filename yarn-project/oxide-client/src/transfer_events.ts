import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { PrivateEventFilter, Wallet } from '@aztec/aztec.js/wallet';
import type { InTx } from '@aztec/stdlib/tx';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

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
  /**
   * Opaque app-defined meta blob, passed through verbatim; all-zero when the sender attached none. Sender-asserted
   * and unvalidated: treat as untrusted input, a label rather than payment proof.
   */
  meta: Fr[];
  /** Tx and block the event was emitted in. */
  tx: InTx;
}

/** Fetches Transfer events delivered to `scopes`. The verifiable fact is the note itself, not the event. */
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
  return events.map(({ event, metadata }) => ({
    from: event.from,
    to: event.to,
    amount: event.amount,
    meta: event.meta.map(f => new Fr(f)),
    tx: metadata,
  }));
}
