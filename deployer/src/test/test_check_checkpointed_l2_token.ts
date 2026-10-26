import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { expectedL2Token, recordedL2Token, verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { predictTokenInstance } from '../bridge/token_immutables.js';
import { oxideConstant } from '../lib/oxide_constants.js';
import { tokenImmutables } from './fixtures.js';

const classId = `0x${'0'.repeat(63)}7`;
const rollupText = `0x${'3'.repeat(40)}`;
// The first field of a delayed public mutable: sdc.post is set (bit 64) to the delay (bits 72 to 103).
const lockedDelay = new Fr((1n << 64n) | (oxideConstant('TOKEN_UPDATE_DELAY') << 72n));

async function fixture() {
  const instance = await predictTokenInstance(classId, tokenImmutables);
  const tags: string[] = [];
  const node = {
    getNodeInfo: async () => ({
      realProofs: true,
      l1ChainId: 1,
      l1ContractAddresses: { rollupAddress: EthAddress.fromString(rollupText) },
    }),
    getContract: async (_address: unknown, tag: string) => {
      tags.push(`contract:${tag}`);
      return instance as typeof instance | undefined;
    },
    getPublicStorageAt: async (tag: string) => {
      tags.push(`storage:${tag}`);
      return lockedDelay;
    },
    getBlockNumber: async (tag: string) => {
      tags.push(`block:${tag}`);
      return 123;
    },
  };
  const expected = {
    token: instance.address.toString(),
    classId,
    immutables: tokenImmutables,
    chainId: '1',
    rollup: rollupText,
  };
  return { node, tags, expected, instance };
}

type Node = Parameters<typeof verifyCheckpointedL2Token>[0];

test('requires the token instance its immutables give and a locked delay at the checkpointed tip', async () => {
  const { node, tags, expected, instance } = await fixture();
  const result = await verifyCheckpointedL2Token(node as unknown as Node, expected);
  assert.equal(result.checkpointedBlock, 123);
  assert.equal(result.immutablesHash, instance.immutablesHash.toString());
  assert.equal(result.portal, tokenImmutables.portal);
  assert.equal(tags[0], 'contract:checkpointed');
  assert.ok(tags.filter(tag => tag.startsWith('storage:')).every(tag => tag === 'storage:checkpointed'));
  assert.equal(tags.at(-1), 'block:checkpointed');
});

test('rejects a missing token, another instance, an unlocked delay or other immutables', async () => {
  const missing = await fixture();
  missing.node.getContract = async () => undefined;
  await assert.rejects(
    verifyCheckpointedL2Token(missing.node as unknown as Node, missing.expected),
    /absent at the checkpointed tip/,
  );

  const updated = await fixture();
  updated.node.getContract = async () => ({ ...updated.instance, currentContractClassId: new Fr(9) });
  await assert.rejects(
    verifyCheckpointedL2Token(updated.node as unknown as Node, updated.expected),
    /instance differs from the instance its immutables give/,
  );

  const unlocked = await fixture();
  unlocked.node.getPublicStorageAt = async () => Fr.ZERO;
  await assert.rejects(
    verifyCheckpointedL2Token(unlocked.node as unknown as Node, unlocked.expected),
    /has not locked its class-update delay/,
  );

  const otherPortal = await fixture();
  await assert.rejects(
    verifyCheckpointedL2Token(otherPortal.node as unknown as Node, {
      ...otherPortal.expected,
      immutables: { ...tokenImmutables, portal: `0x${'9'.repeat(40)}` },
    }),
    /address differs from the address its immutables and class give/,
  );
});

test('rejects a node for a different Rollup', async () => {
  const { node, expected } = await fixture();
  await assert.rejects(
    verifyCheckpointedL2Token(node as unknown as Node, { ...expected, rollup: `0x${'4'.repeat(40)}` }),
    /Rollup differs/,
  );
});

test('reads the expected token from a bridge record', () => {
  const expected = expectedL2Token({
    token: `0x${'2'.repeat(64)}`,
    l1ChainId: 11155111,
    rollup: rollupText,
    l2Artifact: { classId },
    l2Deployment: { immutables: tokenImmutables },
  });
  assert.deepEqual(expected, {
    token: `0x${'2'.repeat(64)}`,
    classId,
    immutables: tokenImmutables,
    chainId: '11155111',
    rollup: rollupText,
  });
});

test('a bridge with a revision keeps its recorded token, and a changed token class or input fails', async () => {
  const instance = await predictTokenInstance(classId, tokenImmutables);
  const l2Deployment = {
    address: instance.address.toString(),
    classId,
    immutables: { ...tokenImmutables, portal: tokenImmutables.portal.toUpperCase().replace('0X', '0x') },
    immutablesHash: instance.immutablesHash.toString(),
    locked: true,
    verifiedAt: 'checkpointed',
  };
  const recorded = recordedL2Token({ l2Deployment }, classId, tokenImmutables);
  assert.equal(recorded.address, instance.address.toString());
  assert.equal(recorded.classId, classId);

  assert.throws(
    () => recordedL2Token({ l2Deployment }, `0x${'0'.repeat(63)}8`, tokenImmutables),
    /token code change needs a new bridge factory and bridge/,
  );
  assert.throws(
    () => recordedL2Token({ l2Deployment }, classId, { ...tokenImmutables, symbol: 'OTHER' }),
    /prepared token immutables differ/,
  );
  assert.throws(() => recordedL2Token({}, classId, tokenImmutables), /l2Deployment must be an object/);
});
