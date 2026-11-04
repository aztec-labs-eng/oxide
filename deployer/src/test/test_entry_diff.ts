import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deletedEntryValues } from '../composer/entry_diff.js';

const bridge = (bridgeId: string, key: string, depositSubsidy?: string) => ({
  key,
  bridgeId,
  portal: `0x${bridgeId === 'brg-dai' ? 'aa' : 'bb'}`,
  ...(depositSubsidy ? { depositSubsidy } : {}),
});

const base = {
  deploymentId: 'dep-app',
  gitSha: 'old-sha',
  deployedAt: 'first',
  updatedAt: 'first',
  warnings: ['funded-deposit-smoke-skipped'],
  forwardingTable: '0x01',
  ensDomain: '',
  bridges: [bridge('brg-dai', 'dai', '0x11'), bridge('brg-usdc', 'usdc')],
  features: {
    sky: {
      project: 'sky',
      bridges: { dai: 'brg-dai' },
      contracts: { router: '0x21', vault: '0x22' },
      variables: { maxDeposit: '1000', paused: false },
    },
  },
};

test('an entry that changes only its publication fields deletes nothing', () => {
  const next = { ...base, gitSha: 'new-sha', updatedAt: 'later', warnings: [], label: 'v1.0.1', revisions: [{}] };
  assert.deepEqual(deletedEntryValues(base, next), {});
});

test('an overwritten top-level value is listed with its old value', () => {
  assert.deepEqual(deletedEntryValues(base, { ...base, forwardingTable: '0x02' }), { forwardingTable: '0x01' });
});

test('hex values that differ only in case are the same value', () => {
  assert.deepEqual(deletedEntryValues({ ...base, forwardingTable: '0xAB' }, { ...base, forwardingTable: '0xab' }), {});
});

test('a changed bridge is matched by bridge ID in any order and keeps its ID and key', () => {
  const next = { ...base, bridges: [bridge('brg-usdc', 'usdc'), bridge('brg-dai', 'dai', '0x12')] };
  assert.deepEqual(deletedEntryValues(base, next), {
    bridges: [{ bridgeId: 'brg-dai', key: 'dai', depositSubsidy: '0x11' }],
  });
});

test('added values delete nothing: a new bridge, a new optional field, a new feature contract', () => {
  const next = {
    ...base,
    ensDomain: '',
    accountServiceUrl: 'https://accounts',
    bridges: [bridge('brg-dai', 'dai', '0x11'), bridge('brg-usdc', 'usdc', '0x13'), bridge('brg-susds', 'susds')],
    features: { sky: { ...base.features.sky, contracts: { ...base.features.sky.contracts, keeper: '0x23' } } },
  };
  assert.deepEqual(deletedEntryValues(base, next), {});
});

test('a redeployed or removed feature contract and a changed variable are listed in the shape of the entry', () => {
  const next = {
    ...base,
    features: {
      sky: { ...base.features.sky, contracts: { router: '0x31' }, variables: { maxDeposit: '2000', paused: false } },
    },
  };
  assert.deepEqual(deletedEntryValues(base, next), {
    features: { sky: { contracts: { router: '0x21', vault: '0x22' }, variables: { maxDeposit: '1000' } } },
  });
});

test('a removed field and a removed bridge are listed with their old values', () => {
  const { forwardingTable: _table, ...withoutTable } = base;
  const next = { ...withoutTable, bridges: [bridge('brg-dai', 'dai', '0x11')] };
  assert.deepEqual(deletedEntryValues(base, next), { forwardingTable: '0x01', bridges: [bridge('brg-usdc', 'usdc')] });
});
