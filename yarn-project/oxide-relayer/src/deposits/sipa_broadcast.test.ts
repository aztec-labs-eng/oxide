import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { Tx } from '@aztec/stdlib/tx';

import { encodeDepositIntentData, encodeIntentPayload } from '@oxide/l1-contracts';
import { BYTES_PER_FIELD } from '@oxide/oxide-lib/field_bytes.js';
import {
  SIPA_INTENT_BROADCAST_TIERS,
  type SipaIntentBroadcastTier,
  packIntentPayload,
} from '@oxide/oxide-lib/intent_payload.js';

import { describe, expect, it } from '@jest/globals';
import type { Hex } from 'viem';

import { extractSipaBroadcasts, sipaBroadcastEventSelector } from './sipa_broadcast.js';

const IMPLEMENTATION = EthAddress.random();
const RECOVERY = EthAddress.random();
const POOL = EthAddress.random();
const FEE_STORE = EthAddress.random();

/** The largest `intentData` (with no proofs) whose frame still fits `tier`, so the packer cannot pick a smaller one. */
function intentDataFilling(tier: SipaIntentBroadcastTier): Hex {
  const capacity = tier.fields * BYTES_PER_FIELD;
  let intentData: Hex = '0x';
  for (let words = 1; ; words++) {
    const grown = `0x${'ab'.repeat(words * 32)}` as Hex;
    if (encodeIntentPayload(grown, '0x').length / 2 - 1 > capacity) {
      return intentData;
    }
    intentData = grown;
  }
}

/** A broadcast tx carrying `payload` on whichever tier `packIntentPayload` picks for it. */
async function broadcastTx(payload: Hex): Promise<Tx> {
  const selector = await sipaBroadcastEventSelector();
  const { bytesLen, fields } = packIntentPayload(Buffer.from(payload.slice(2), 'hex'));
  const values = [
    selector.toField(),
    IMPLEMENTATION.toField(),
    RECOVERY.toField(),
    POOL.toField(),
    FEE_STORE.toField(),
    new Fr(1n),
    new Fr(bytesLen),
    ...fields,
  ];
  return { publicFunctionCalldata: [{ values }] } as unknown as Tx;
}

describe('SIPA broadcast extraction', () => {
  // The relayer only decodes a public call whose argument count matches a declared tier, and a miss is silent:
  // `extractSipaBroadcasts` skips the call, so the deposit is stranded behind nothing but a generic warning. Every
  // tier a client can broadcast on must therefore be in that length set.
  it.each(SIPA_INTENT_BROADCAST_TIERS.map(tier => [tier.method, tier] as const))(
    'decodes a broadcast filling the %s tier',
    async (_method, tier) => {
      const intentData = intentDataFilling(tier);
      const payload = encodeIntentPayload(intentData, '0x');
      expect(packIntentPayload(Buffer.from(payload.slice(2), 'hex')).tier).toBe(tier);

      const [broadcast] = extractSipaBroadcasts(await broadcastTx(payload), await sipaBroadcastEventSelector());
      expect(broadcast).toBeDefined();
      expect(broadcast.intentData).toBe(intentData);
      expect(broadcast.proofs).toBe('0x');
      expect(broadcast.implementation).toEqual(IMPLEMENTATION);
      expect(broadcast.resweepable).toBe(true);
    },
  );

  it('decodes the deposit intent, which rides the smallest tier', async () => {
    const intentData = encodeDepositIntentData(`0x${'cd'.repeat(32)}`);
    const tx = await broadcastTx(encodeIntentPayload(intentData, '0x'));
    const [broadcast] = extractSipaBroadcasts(tx, await sipaBroadcastEventSelector());
    expect(broadcast.intentData).toBe(intentData);
    expect(broadcast.recoveryAddress).toEqual(RECOVERY);
    expect(broadcast.depositPool).toEqual(POOL);
    expect(broadcast.depositFeeStore).toEqual(FEE_STORE);
  });

  it('skips a call whose argument count matches no tier', async () => {
    const tx = await broadcastTx(encodeIntentPayload(encodeDepositIntentData(`0x${'cd'.repeat(32)}`), '0x'));
    const { values } = tx.publicFunctionCalldata[0];
    const truncated = { publicFunctionCalldata: [{ values: values.slice(0, -1) }] } as unknown as Tx;
    expect(extractSipaBroadcasts(truncated, await sipaBroadcastEventSelector())).toHaveLength(0);
  });
});
