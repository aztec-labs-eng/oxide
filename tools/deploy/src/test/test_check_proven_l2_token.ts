import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { verifyProvenL2Token } from '../check_proven_l2_token.js';

const tokenText = `0x${'1'.repeat(64)}`;
const portalText = `0x${'2'.repeat(40)}`;
const rollupText = `0x${'3'.repeat(40)}`;
const token = AztecAddress.fromStringUnsafe(tokenText);

function fixture() {
  const tags: string[] = [];
  const node = {
    getNodeInfo: async () => ({ realProofs: true, l1ChainId: 1,
      l1ContractAddresses: { rollupAddress: EthAddress.fromString(rollupText) } }),
    getContract: async (_address: AztecAddress, tag: string) => {
      tags.push(`contract:${tag}`);
      return { address: token, currentContractClassId: new Fr(9) };
    },
    getPublicStorageAt: async (tag: string, _address: AztecAddress, slot: Fr) => {
      tags.push(`storage:${tag}:${slot.toString()}`);
      return EthAddress.fromString(portalText).toField();
    },
    getBlockNumber: async (tag: string) => { tags.push(`block:${tag}`); return 123; },
  };
  return { node, tags };
}

type Node = Parameters<typeof verifyProvenL2Token>[0];

test('requires the token and Portal binding at the proven tip', async () => {
  const { node, tags } = fixture();
  const result = await verifyProvenL2Token(node as unknown as Node,
    tokenText, portalText, '1', rollupText);
  assert.equal(result.provenBlock, 123);
  assert.deepEqual(tags, ['contract:proven', `storage:proven:${new Fr(1).toString()}`, 'block:proven']);
});

test('rejects a missing proven token or wrong Portal binding', async () => {
  const missing = fixture();
  missing.node.getContract = async () => undefined as never;
  await assert.rejects(verifyProvenL2Token(missing.node as unknown as Node,
    tokenText, portalText, '1', rollupText), /absent at the proven tip/);

  const wrongPortal = fixture();
  wrongPortal.node.getPublicStorageAt = async () => Fr.ZERO;
  await assert.rejects(verifyProvenL2Token(wrongPortal.node as unknown as Node,
    tokenText, portalText, '1', rollupText), /different Portal binding/);
});

test('rejects a node for a different Rollup', async () => {
  const { node } = fixture();
  await assert.rejects(verifyProvenL2Token(node as unknown as Node,
    tokenText, portalText, '1', `0x${'4'.repeat(40)}`), /Rollup differs/);
});
