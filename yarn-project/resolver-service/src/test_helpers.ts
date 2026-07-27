import { TxHash } from '@aztec/stdlib/tx';

import type { Address } from 'viem';

import { type ResolutionRecord, type ResolverStore, SIPAState } from './resolver_store.js';

/** By default builds an UNFUNDED resolution record with placeholder fields; let's caller override defaults. */
export function record(sipa: Address, override: Partial<ResolutionRecord> = {}): ResolutionRecord {
  return {
    recipientCommitment: '0x',
    sharedSecret: '0x',
    recoveryAddress: '0x' as Address,
    recipientL2Address: '0x',
    rollupVersion: 1n,
    depositPool: '0x' as Address,
    depositFeeStore: '0x' as Address,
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
