import { encodeTxStartMarker } from '@aztec-labs/blob-lib/encoding';
import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { PublicDataWrite, RevertCode } from '@aztec-labs/stdlib/avm';
import { PrivateLog } from '@aztec-labs/stdlib/logs';
import { TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import {
  computeTxEffectCategoryHash,
  computeTxEffectLeafFromHint,
  decodeTxEffectHint,
  toTxEffectHintData,
} from './tx_effect_hint.js';
import { TxEffectHintDataSchema } from './types.js';

const SHAPES = {
  minimal: {
    numNoteHashes: 0,
    numNullifiers: 1,
    numL2ToL1Msgs: 0,
    numPublicDataWrites: 0,
    numPrivateLogs: 0,
    numPublicCallsPerTx: 0,
    numContractClassLogs: 0,
  },
  typical: {
    numNoteHashes: 2,
    numNullifiers: 2,
    numL2ToL1Msgs: 1,
    numPublicDataWrites: 1,
    numPrivateLogs: 3,
    numPublicCallsPerTx: 0,
    numContractClassLogs: 0,
  },
  full: {
    numNoteHashes: 2,
    numNullifiers: 2,
    numL2ToL1Msgs: 1,
    numPublicDataWrites: 2,
    numPrivateLogs: 2,
    numPublicCallsPerTx: 1,
    numPublicLogsPerCall: 1,
    numContractClassLogs: 1,
  },
  maximal: {
    numNoteHashes: 64,
    numNullifiers: 64,
    numL2ToL1Msgs: 8,
    numPublicDataWrites: 64,
    numPrivateLogs: 64,
    numPublicCallsPerTx: 1,
    numPublicLogsPerCall: 1,
    numContractClassLogs: 1,
  },
};

const blobLogs = (logs: { toBlobFields(): Fr[] }[]) => logs.map(log => log.toBlobFields());

describe('tx effect hint', () => {
  it.each(Object.entries(SHAPES))('matches the stdlib leaf for a %s tx', async (_, shape) => {
    const effect = await TxEffect.random(shape);
    const data = await toTxEffectHintData(effect);
    expect(await computeTxEffectLeafFromHint(data)).toEqual(await effect.computeTxEffectsTreeLeaf());
  });

  it('matches the stdlib leaf for a reverted tx', async () => {
    const effect = TxEffect.from({ ...(await TxEffect.random(SHAPES.full)), revertCode: RevertCode.fromNumber(1) });
    const data = await toTxEffectHintData(effect);
    expect(await computeTxEffectLeafFromHint(data)).toEqual(await effect.computeTxEffectsTreeLeaf());
  });

  it('round-trips through the schema and decodes to the view the enclave reads', async () => {
    const effect = await TxEffect.random(SHAPES.full);
    const data = await TxEffectHintDataSchema.parseAsync(JSON.parse(jsonStringify(await toTxEffectHintData(effect))));
    const view = decodeTxEffectHint(data);
    expect(view.txHash).toEqual(effect.txHash);
    expect(view.noteHashes).toEqual(effect.noteHashes);
    expect(view.nullifiers).toEqual(effect.nullifiers);
    expect(view.l2ToL1Msgs).toEqual(effect.l2ToL1Msgs);
    expect(blobLogs(view.privateLogs)).toEqual(blobLogs(effect.privateLogs));
    expect(view.privateLogs.map(log => log.emittedLength)).toEqual(effect.privateLogs.map(log => log.emittedLength));
    expect(await computeTxEffectLeafFromHint(data)).toEqual(await effect.computeTxEffectsTreeLeaf());
  });

  it('rejects a count that differs from the start marker', async () => {
    const data = await toTxEffectHintData(await TxEffect.random(SHAPES.typical));
    expect(() => decodeTxEffectHint({ ...data, nullifiers: data.nullifiers.slice(1) })).toThrow(
      'nullifiers: 1 sent, tx start marker declares 2',
    );
    expect(() => decodeTxEffectHint({ ...data, noteHashes: [...data.noteHashes, Fr.ONE] })).toThrow('noteHashes');
    expect(() => decodeTxEffectHint({ ...data, l2ToL1Msgs: [] })).toThrow('l2ToL1Msgs');
    expect(() => decodeTxEffectHint({ ...data, privateLogs: data.privateLogs.slice(1) })).toThrow('privateLogs');
    const shortened = data.privateLogs.map((log, i) => (i === 0 ? log.slice(1) : log));
    expect(() => decodeTxEffectHint({ ...data, privateLogs: shortened })).toThrow('privateLogs fields');
  });

  it('rejects a private log longer than the protocol size', async () => {
    const data = await toTxEffectHintData(await TxEffect.random(SHAPES.minimal));
    const log = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS + 1 }, () => Fr.random());
    const txStartMarker = encodeTxStartMarker({
      numBlobFields: 4 + 1 + log.length,
      revertCode: 0,
      numNoteHashes: 0,
      numNullifiers: 1,
      numL2ToL1Msgs: 0,
      numPublicDataWrites: 0,
      numPrivateLogs: 1,
      privateLogsLength: log.length,
      publicLogsLength: 0,
      contractClassLogLength: 0,
    });
    expect(() => decodeTxEffectHint({ ...data, txStartMarker, privateLogs: [log] })).toThrow('maximum is 16');
  });

  it('rejects a field that is not a tx start marker', async () => {
    const data = await toTxEffectHintData(await TxEffect.random(SHAPES.typical));
    expect(() => decodeTxEffectHint({ ...data, txStartMarker: Fr.random() })).toThrow('invalid tx start marker');
  });
});

// The enclave runs the oxide-lib-tee original of this code against the @aztec-labs versions of oxide-lib-tee, and
// oxide-lib runs its copy against its own versions. The fixed values come from the enclave build. A failure means that
// the copy no longer computes what the enclave computes.
describe('tx effect hint fixed vectors', () => {
  const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const counting = (first: number, count: number) => Array.from({ length: count }, (_, i) => new Fr(first + i));

  const FIXED_HINT = {
    txStartMarker: '0x00000000009c7075180002000200010001000100050000000000000000000010',
    txHash: hex(0x1234),
    transactionFee: hex(77),
    noteHashes: [hex(100), hex(101)],
    nullifiers: [hex(200), hex(201)],
    l2ToL1Msgs: [hex(300)],
    privateLogs: [[hex(500), hex(501), hex(502), hex(503), hex(504)]],
    publicDataWritesHash: '0x296f0ff178e92ff22869e2425eb508110764a58c4991756d1311a7984b312734',
    publicLogsHash: hex(0),
    contractClassLogHash: hex(0),
  };

  it('encodes a fixed tx effect to the fixed hint', async () => {
    const logFields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, (_, i) => (i < 5 ? new Fr(500 + i) : Fr.ZERO));
    const effect = new TxEffect(
      RevertCode.OK,
      new TxHash(new Fr(0x1234)),
      new Fr(77),
      counting(100, 2),
      counting(200, 2),
      counting(300, 1),
      [new PublicDataWrite(new Fr(400), new Fr(401))],
      [new PrivateLog(logFields as PrivateLog['fields'], 5)],
      [],
      [],
    );
    expect(JSON.parse(jsonStringify(await toTxEffectHintData(effect)))).toEqual(FIXED_HINT);
  });

  it('computes the fixed tx effects tree leaf of the fixed hint', async () => {
    const hint = await TxEffectHintDataSchema.parseAsync(FIXED_HINT);
    expect((await computeTxEffectLeafFromHint(hint)).toString()).toBe(
      '0x26fdcb3b80d914272fcf0a9582a6d51379a9cb817520d4136631f3b57807897c',
    );
  });

  it('computes the fixed hash of a tx effect category', async () => {
    expect((await computeTxEffectCategoryHash(counting(1, 3))).toString()).toBe(
      '0x0e26fc49b405a84400a34c61b99ff2ffbf0596c0c00a16d11c13625d5c26ac35',
    );
  });
});
