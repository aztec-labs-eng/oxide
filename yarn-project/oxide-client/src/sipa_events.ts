import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { PrivateEventFilter, Wallet } from '@aztec/aztec.js/wallet';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

import { type Hex, toHex } from 'viem';

/** Minimum amount of info the recipient needs to find a SIPA and the corresponding deposit. */
export interface SipaEvent {
  sharedSecretSalt: Fr;
  resweepable: boolean;
  intentHash: Hex;
}

/**
 * Notify the recipient of a SIPA. Batch the sweep broadcast into the same L2 transaction.
 * TODO(benesjan): Fit intentHash into one field and drop this helper and the event above.
 */
export function notifySipaRecipient(
  token: OxideTokenContract,
  recipient: AztecAddress,
  event: SipaEvent,
): ContractFunctionInteraction {
  const intentHash = BigInt(event.intentHash);
  return token.methods.notify_sipa_recipient(
    recipient,
    event.sharedSecretSalt,
    event.resweepable,
    intentHash >> 128n,
    intentHash & ((1n << 128n) - 1n),
  );
}

/** Read SIPA events after contract sync. Register the sender with the wallet before calling this function. */
export async function fetchSipaEvents(
  wallet: Pick<Wallet, 'getPrivateEvents'>,
  token: AztecAddress,
  recipient: AztecAddress,
  filter: Pick<PrivateEventFilter, 'fromBlock' | 'toBlock' | 'txHash'> = {},
): Promise<SipaEvent[]> {
  const events = await wallet.getPrivateEvents<{
    shared_secret_salt: bigint;
    resweepable: boolean;
    intent_hash_hi: bigint;
    intent_hash_lo: bigint;
  }>(OxideTokenContract.events.SIPA, { ...filter, contractAddress: token, scopes: [recipient] });
  return events.map(({ event }) => ({
    sharedSecretSalt: new Fr(event.shared_secret_salt),
    resweepable: event.resweepable,
    intentHash: toHex((event.intent_hash_hi << 128n) | event.intent_hash_lo, { size: 32 }),
  }));
}
