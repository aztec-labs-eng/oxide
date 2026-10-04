import { Buffer32 } from '@aztec/foundation/buffer';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { describe, expect, it } from '@jest/globals';
import { type Hex, encodePacked } from 'viem';

import { getWithdrawContentHash } from './content_hash.js';
import {
  LEGACY_WITHDRAWAL_LOG_LENGTH,
  computeLegacyWithdrawalMessageHash,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
  decodeLegacyPublishedWithdrawal,
  decodePublishedWithdrawal,
} from './published_withdrawal.js';

const TAG = new Fr(0x7a9n);
const L2_TOKEN = AztecAddress.fromFieldUnsafe(new Fr(0xb0bn));
const PORTAL = EthAddress.fromString('0x00000000000000000000000000000000000000aa');
const ROLLUP_VERSION = 3n;
const CHAIN_ID = 11155111n;
const RECIPIENT = EthAddress.fromString('0xaabbccddeeff00112233445566778899aabbccdd');
const RANDOMNESS = Fr.fromHexString('0x2222333344445555666677778888999900001111aaaabbbbccccddddeeeeffff');
const SIGNATURE = { sLo: new Fr(1n), sHi: new Fr(2n), rLo: new Fr(3n), rHi: new Fr(4n) };
const SIGNATURE_FIELDS = [SIGNATURE.sLo, SIGNATURE.sHi, SIGNATURE.rLo, SIGNATURE.rHi];
const TX_HASH = TxHash.fromString('0x0000000000000000000000000000000000000000000000000000000000000001');

/** The outbox leaf as the Aztec `Hash.sha256ToField(DataStructures.L2ToL1Msg)` computes it on L1. */
function solidityMessageHash(content: Fr): Fr {
  const encoded = encodePacked(
    ['bytes32', 'uint256', 'address', 'uint256', 'bytes32'],
    [L2_TOKEN.toString() as Hex, ROLLUP_VERSION, PORTAL.toString() as Hex, CHAIN_ID, content.toString() as Hex],
  );
  return sha256ToField([Buffer.from(encoded.slice(2), 'hex')]);
}

describe('decodeLegacyPublishedWithdrawal', () => {
  const fields = [
    TAG,
    RECIPIENT.toField(),
    new Fr(1234567890n),
    new Fr(225588n),
    new Fr(75317531n),
    RANDOMNESS,
    ...SIGNATURE_FIELDS,
  ];

  it('reads the log layout of label v4 (git sha 47049bfce9f7)', () => {
    expect(fields).toHaveLength(LEGACY_WITHDRAWAL_LOG_LENGTH);
    expect(decodeLegacyPublishedWithdrawal(fields)).toEqual({
      l1Recipient: RECIPIENT,
      amount: 1234567890n,
      processorTip: 225588n,
      proverTip: 75317531n,
      randomness: RANDOMNESS,
      signature: SIGNATURE,
    });
  });

  it('computes the message hash and withdrawal id that the v4 portal checks', () => {
    const withdrawal = decodeLegacyPublishedWithdrawal(fields);
    const messageHash = computeLegacyWithdrawalMessageHash({
      withdrawal,
      l2Token: L2_TOKEN,
      portal: PORTAL,
      rollupVersion: ROLLUP_VERSION,
      chainId: CHAIN_ID,
    });

    expect(messageHash).toEqual(
      solidityMessageHash(Fr.fromHexString('0x00ac3bc2951310a614dc2a9eb6c37b9ccafb69225a61b09d34207f693d944ec1')),
    );
    expect(computeWithdrawalId(TX_HASH, messageHash).toString()).toMatchInlineSnapshot(
      `"0x40f18f304b2aa33dfa366e5c14a9ca8e3381dee8de4552a83609cf930ba96351"`,
    );
  });

  it('rejects a log that does not have the legacy length', () => {
    expect(() => decodeLegacyPublishedWithdrawal(fields.slice(0, -1))).toThrow(/has 10 fields, got 9/);
  });
});

describe('decodePublishedWithdrawal', () => {
  it('reads the current log layout', () => {
    const executor = EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233');
    const userPayloadHash = new Fr(0xabcn);
    const fields = [
      TAG,
      executor.toField(),
      userPayloadHash,
      new Fr(1234567890n),
      new Fr(75317531n),
      RANDOMNESS,
      RECIPIENT.toField(),
      new Fr(5n),
      ...SIGNATURE_FIELDS,
    ];

    const withdrawal = decodePublishedWithdrawal(fields);
    const messageHash = computeWithdrawalMessageHash({
      withdrawal,
      l2Token: L2_TOKEN,
      portal: PORTAL,
      rollupVersion: ROLLUP_VERSION,
      chainId: CHAIN_ID,
    });

    expect(withdrawal).toEqual({
      executor,
      userPayloadHash,
      amount: 1234567890n,
      proverTip: 75317531n,
      randomness: RANDOMNESS,
      recipient: RECIPIENT,
      relayerTip: 5n,
      signature: SIGNATURE,
    });
    expect(messageHash).toEqual(
      solidityMessageHash(getWithdrawContentHash(executor, userPayloadHash, 1234567890n, 75317531n, RANDOMNESS)),
    );
  });
});

describe('computeWithdrawalId', () => {
  it('is sha256 of the creation tx hash followed by the message hash, as the TEE signer computes it', () => {
    const txHash = TxHash.fromString('0x0000000000000000000000000000000000000000000000000000000000000001');
    const messageHash = Fr.fromHexString('0x0000000000000000000000000000000000000000000000000000000000000abc');

    expect(computeWithdrawalId(txHash, messageHash)).toEqual(
      Buffer32.fromString('0xfbf2f807ea0aa86bdd4fa805d6fe419c8d9795a9e4db6479c5dd236aa94ca466'),
    );
  });
});
