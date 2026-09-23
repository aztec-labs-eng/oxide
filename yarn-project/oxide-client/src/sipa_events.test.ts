import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';

import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import { type SipaEvent, findNotifiedSipaSweeps } from './sipa_events.js';

const FACTORY = '0x00000000000000000000000000000000000000f1' as Address;
const IMPLEMENTATION = '0x00000000000000000000000000000000000000f2' as Address;
const OWNER = '0x00000000000000000000000000000000000000f3' as Address;
const SIPA = '0x00000000000000000000000000000000000000f4' as Address;
const OTHER_SIPA = '0x00000000000000000000000000000000000000f5' as Address;
const ROLLUP_VERSION = 7n;
const INTENT_HASH = `0x${'11'.repeat(32)}` as Hex;

function fakeClient(swept: SipaEvent, sweeps = [{ index: 3n, amount: 100n }]) {
  const predictions: unknown[][] = [];
  const fromBlocks: unknown[] = [];
  const recoveryCommitment = deriveRecoveryCommitment(swept.sharedSecretSalt, EthAddress.fromString(OWNER)).toString();
  const client = {
    readContract: ({ address, functionName, args }: { address: Address; functionName: string; args: unknown[] }) => {
      expect(address).toBe(FACTORY);
      expect(functionName).toBe('predictSIPA');
      predictions.push(args);
      const [, intentHash, commitment, , resweepable] = args;
      const matches =
        intentHash === swept.intentHash && commitment === recoveryCommitment && resweepable === swept.resweepable;
      return Promise.resolve(matches ? SIPA : OTHER_SIPA);
    },
    getContractEvents: ({ address, fromBlock }: { address: Address; fromBlock: unknown }) => {
      fromBlocks.push(fromBlock);
      return Promise.resolve(address === SIPA ? sweeps.map(args => ({ args, blockNumber: 9n })) : []);
    },
  };
  return { client: client as unknown as PublicClient, predictions, fromBlocks };
}

describe('findNotifiedSipaSweeps', () => {
  const opts = { sipaFactory: FACTORY, implementation: IMPLEMENTATION, owner: OWNER, rollupVersion: ROLLUP_VERSION };

  it('predicts each SIPA from the notified intent hash and salt', async () => {
    const event: SipaEvent = { sharedSecretSalt: Fr.random(), resweepable: false, intentHash: INTENT_HASH };
    const { client, predictions } = fakeClient(event);

    const sweeps = await findNotifiedSipaSweeps(client, [event], opts);

    expect(predictions).toEqual([
      [
        IMPLEMENTATION,
        INTENT_HASH,
        deriveRecoveryCommitment(event.sharedSecretSalt, EthAddress.fromString(OWNER)).toString(),
        ROLLUP_VERSION,
        false,
      ],
    ]);
    expect(sweeps).toEqual([{ event, sipa: SIPA, index: 3n, amount: 100n }]);
  });

  it('finds nothing for a notification with a different salt or intent hash', async () => {
    const event: SipaEvent = { sharedSecretSalt: Fr.random(), resweepable: false, intentHash: INTENT_HASH };
    const { client } = fakeClient(event);
    const wrongSalt: SipaEvent = { ...event, sharedSecretSalt: Fr.random() };
    const wrongIntent: SipaEvent = { ...event, intentHash: `0x${'22'.repeat(32)}` };

    const sweeps = await findNotifiedSipaSweeps(client, [wrongSalt, event, wrongIntent], opts);

    expect(sweeps).toEqual([{ event, sipa: SIPA, index: 3n, amount: 100n }]);
  });

  it('returns each sweep once when the recipient gets the same notification twice', async () => {
    const event: SipaEvent = { sharedSecretSalt: Fr.random(), resweepable: false, intentHash: INTENT_HASH };
    const { client, predictions } = fakeClient(event);

    const sweeps = await findNotifiedSipaSweeps(client, [event, { ...event }], opts);

    expect(predictions).toHaveLength(1);
    expect(sweeps).toEqual([{ event, sipa: SIPA, index: 3n, amount: 100n }]);
  });

  it('returns every sweep of a resweepable SIPA from the given block', async () => {
    const event: SipaEvent = { sharedSecretSalt: Fr.random(), resweepable: true, intentHash: INTENT_HASH };
    const { client, predictions, fromBlocks } = fakeClient(event, [
      { index: 3n, amount: 100n },
      { index: 4n, amount: 50n },
    ]);

    const sweeps = await findNotifiedSipaSweeps(client, [event, { ...event }], { ...opts, fromBlock: 5n });

    expect(predictions.map(args => args[4])).toEqual([true]);
    expect(fromBlocks).toEqual([5n]);
    expect(sweeps).toEqual([
      { event, sipa: SIPA, index: 3n, amount: 100n },
      { event, sipa: SIPA, index: 4n, amount: 50n },
    ]);
  });
});
