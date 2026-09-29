import { Buffer32 } from '@aztec/foundation/buffer';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { TxHash } from '@aztec/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import { getWithdrawContentHash } from './content_hash.js';
import {
  type PublishedWithdrawal,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
  decodePublishedWithdrawal,
} from './published_withdrawal.js';

function withdrawal(): PublishedWithdrawal {
  return {
    executor: EthAddress.random(),
    userPayloadHash: Fr.random(),
    amount: 1_000_000n,
    proverTip: 10n,
    randomness: Fr.random(),
    recipient: EthAddress.random(),
    relayerTip: 100n,
    signature: { sLo: new Fr(1n), sHi: new Fr(2n), rLo: new Fr(3n), rHi: new Fr(4n) },
  };
}

function logFields(tag: Fr, w: PublishedWithdrawal): Fr[] {
  return [
    tag,
    w.executor.toField(),
    w.userPayloadHash,
    new Fr(w.amount),
    new Fr(w.proverTip),
    w.randomness,
    w.recipient.toField(),
    new Fr(w.relayerTip),
    w.signature.sLo,
    w.signature.sHi,
    w.signature.rLo,
    w.signature.rHi,
  ];
}

describe('decodePublishedWithdrawal', () => {
  it('reads the payload after the tag in the order withdrawal.nr serializes it', () => {
    const expected = withdrawal();

    expect(decodePublishedWithdrawal(logFields(Fr.random(), expected))).toEqual(expected);
  });

  it('rejects a log that is too short', () => {
    expect(() => decodePublishedWithdrawal(logFields(Fr.random(), withdrawal()).slice(0, 6))).toThrow();
  });
});

describe('computeWithdrawalMessageHash', () => {
  it('builds the outbox leaf from the token, the portal, the content hash, the rollup version, and the chain id', async () => {
    const w = withdrawal();
    const l2Token = await AztecAddress.random();
    const portal = EthAddress.random();

    const hash = computeWithdrawalMessageHash({
      withdrawal: w,
      l2Token,
      portal,
      rollupVersion: 3n,
      chainId: 11155111n,
    });

    expect(hash).toEqual(
      computeL2ToL1MessageHash({
        l2Sender: l2Token,
        l1Recipient: portal,
        content: getWithdrawContentHash(w.executor, w.userPayloadHash, w.amount, w.proverTip, w.randomness),
        rollupVersion: new Fr(3n),
        chainId: new Fr(11155111n),
      }),
    );
  });
});

describe('computeWithdrawalId', () => {
  it('is sha256 of the creation tx hash followed by the message hash', () => {
    const txHash = TxHash.fromString('0x0000000000000000000000000000000000000000000000000000000000000001');
    const messageHash = Fr.fromHexString('0x0000000000000000000000000000000000000000000000000000000000000abc');

    expect(computeWithdrawalId(txHash, messageHash)).toEqual(
      Buffer32.fromString('0xfbf2f807ea0aa86bdd4fa805d6fe419c8d9795a9e4db6479c5dd236aa94ca466'),
    );
  });
});
