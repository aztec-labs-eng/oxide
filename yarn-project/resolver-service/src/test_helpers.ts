import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { type ResolutionRecord, type ResolverStore, SIPAState } from './resolver_store.js';

/** By default builds an UNFUNDED resolution record with placeholder fields; let's caller override defaults. */
export function record(sipa: EthAddress, override: Partial<ResolutionRecord> = {}): ResolutionRecord {
  return {
    recipientCommitment: '0x',
    sharedSecretSalt: '0x',
    recoveryAddress: EthAddress.ZERO,
    recipientL2Address: '0x',
    rollupVersion: 1n,
    depositPool: EthAddress.ZERO,
    depositFeeStore: EthAddress.ZERO,
    sipa,
    day: 1,
    nonce: 0,
    sipaState: SIPAState.UNFUNDED,
    ...override,
  };
}

/** Seeds a record in its target state by driving the real lifecycle transitions from the UNFUNDED insert. */
export async function seed(store: ResolverStore, rec: ResolutionRecord): Promise<void> {
  await store.putResolution(rec);
  if (rec.sipaState === SIPAState.UNFUNDED) {
    return;
  }
  await store.flipToFunded([rec.sipa]);
  if (rec.sipaState === SIPAState.FUNDED) {
    return;
  }
  await store.flipToBroadcasted(rec.sipa, rec.broadcastTxHash ? TxHash.fromString(rec.broadcastTxHash) : TxHash.zero());
}
