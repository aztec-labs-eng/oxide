import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import { chunkRecoveryData } from '@oxide/oxide-lib/withdrawal_recovery_data.js';

import { describe, expect, it } from '@jest/globals';

import { buildRecoveryChunkCapsules } from './capsules.js';

function finalizationData(userPayload: Buffer): WithdrawalFinalizationData {
  return {
    executor: EthAddress.fromNumber(1),
    amount: 1000n,
    proverTip: 10n,
    randomness: new Fr(7n),
    withdrawalSignature: { rHi: new Fr(1n), rLo: new Fr(2n), sHi: new Fr(3n), sLo: new Fr(4n) },
    userPayload,
  };
}

describe('buildRecoveryChunkCapsules', () => {
  it('puts the chunks of all withdrawals at consecutive indexes, and flags the end of each withdrawal', async () => {
    const token = await AztecAddress.random();
    const large = finalizationData(Buffer.alloc(700, 1));
    const small = finalizationData(
      encodePlainWithdrawalPayload({ recipient: EthAddress.fromNumber(5), relayerTip: 3n }),
    );
    const largeChunks = chunkRecoveryData(large);
    expect(largeChunks.length).toBeGreaterThan(1);
    // The flag ends each withdrawal's chunks, so the last chunk of `large` has no next chunk.
    const expectedData = [
      ...largeChunks.map((chunk, k) => [...chunk, k < largeChunks.length - 1 ? Fr.ONE : Fr.ZERO]),
      ...chunkRecoveryData(small).map(chunk => [...chunk, Fr.ZERO]),
    ];

    const capsules = await buildRecoveryChunkCapsules(token, [large, small]);

    const baseSlot = sha256ToField([Buffer.from('OXIDE_TOKEN::RECOVERY_CHUNK')]);
    expect(capsules).toHaveLength(expectedData.length);
    for (const [i, capsule] of capsules.entries()) {
      expect(capsule.contractAddress.equals(token)).toBe(true);
      expect(capsule.storageSlot.equals(await poseidon2Hash([baseSlot, new Fr(i)]))).toBe(true);
      expect(capsule.data).toEqual(expectedData[i]);
    }
  });
});
