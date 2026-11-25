import type { ParsedSpec, PreparedResource, StateFile } from 'etherplan';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getContractAddress } from 'viem';

import { retainedRootPins } from '../deployment/prepare_root_bindings.js';

type Saved = Record<string, Record<string, unknown>>;

const hash = (digit: string): `0x${string}` => `0x${digit.repeat(64)}`;
const chain = { id: 11155111, genesisHash: hash('a') };
const factory = { address: `0x${'f'.repeat(40)}`, codeHash: hash('f') };
const portal = { id: 'contract:portal', kind: 'contract', address: `0x${'1'.repeat(40)}`, createdBy: 'call:deploy' };
const parentAddress = `0x${'2'.repeat(40)}` as const;
const child = { getter: 'SUBSIDY', createNonce: 1, address: getContractAddress({ from: parentAddress, nonce: 1n }) };
const parent = {
  id: 'contract:executor',
  kind: 'contract',
  address: parentAddress,
  salt: hash('3'),
  initcodeHash: hash('4'),
  factory,
  creationProofMode: 'pinned-runtime',
  createdCode: [{ ...child, codeHash: hash('0') }],
};
const resources = [portal, parent] as unknown as PreparedResource[];
const spec = {
  modules: {
    instances: [
      { path: ['portal', { key: 'dai' }], resources: { contract: { portal: portal.id } } },
      { path: ['sky', { key: 'sky' }], resources: { contract: { executor: parent.id } } },
    ],
  },
} as unknown as ParsedSpec;
const proof = { kind: 'create2', method: 'pinned-runtime', factory, createdCode: [{ ...child, codeHash: hash('7') }] };

// The completed root state of the two pin targets, after `change`.
function state(change: (saved: Saved) => void = () => {}, of = chain): StateFile {
  const saved: Saved = {
    [portal.id]: { address: portal.address, salt: null, initcodeHash: null, codeHash: hash('5') },
    [parent.id]: {
      address: parent.address,
      salt: parent.salt,
      initcodeHash: parent.initcodeHash,
      codeHash: hash('6'),
      creationProof: proof,
    },
  };
  change(saved);
  return { formatVersion: 1, chain: of, resources: saved } as unknown as StateFile;
}

test('a root whose pin targets are all in the completed state takes its pins from that state', () => {
  assert.deepEqual(retainedRootPins(spec, resources, state(), chain), {
    bridges: { dai: { portalCodeHash: hash('5') } },
    features: {
      sky: {
        executor: {
          address: parent.address,
          salt: parent.salt,
          initcodeHash: parent.initcodeHash,
          codeHash: hash('6'),
          created: [{ getter: 'SUBSIDY', createNonce: 1, address: child.address.toLowerCase(), codeHash: hash('7') }],
        },
      },
    },
  });
});

test('a root has no retained pins when the completed state has one target with another identity', () => {
  const other = `0x${'9'.repeat(40)}`;
  const changes: Record<string, (saved: Saved) => void> = {
    'a Portal that the state does not have': saved => delete saved[portal.id],
    'a Portal at another address': saved => (saved[portal.id]!.address = other),
    'a Portal without a code hash': saved => (saved[portal.id]!.codeHash = null),
    'a parent with another salt': saved => (saved[parent.id]!.salt = hash('8')),
    'a parent with another initcode': saved => (saved[parent.id]!.initcodeHash = hash('8')),
    'a parent from another factory': saved =>
      (saved[parent.id]!.creationProof = { ...proof, factory: { ...factory, address: other } }),
    'a parent without a pinned creation proof': saved =>
      (saved[parent.id]!.creationProof = { kind: 'create2', factory }),
    'a parent with another child': saved =>
      (saved[parent.id]!.creationProof = { ...proof, createdCode: [{ ...child, address: other }] }),
    'a parent with one more child': saved =>
      (saved[parent.id]!.creationProof = { ...proof, createdCode: [...proof.createdCode, ...proof.createdCode] }),
  };
  for (const [name, change] of Object.entries(changes))
    assert.equal(retainedRootPins(spec, resources, state(change), chain), undefined, name);
  assert.equal(retainedRootPins(spec, resources, null, chain), undefined, 'no completed state');
  const elsewhere = state(undefined, { ...chain, genesisHash: hash('b') });
  assert.equal(retainedRootPins(spec, resources, elsewhere, chain), undefined, 'a state of another chain');
});
