import type { ParsedSpec, Plan, PreparedResource } from 'etherplan';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PublicClient } from 'viem';

import { prepareOwnerCallInputs } from '../deployment/owner_call_inputs.js';

const owner = `0x${'1'.repeat(40)}`;
const address = `0x${'2'.repeat(40)}`;
const call = {
  id: 'call:pricing',
  kind: 'call',
  address,
  method: 'setFlowPricing',
  abi: [],
  check: { functionName: '$flowPricing', args: [0] },
  before: { expected: ['0', '0'] },
} as unknown as PreparedResource;
const spec = {
  modules: { instances: [{ path: ['bridge', { key: 'dai' }], resources: { call: { setFlowPricing0: call.id } } }] },
} as unknown as ParsedSpec;
function fixture(options: { absent?: boolean; wrongOwner?: boolean } = {}) {
  const variables = { portalOwner: owner, bridges: { dai: { flowPricing: { flow0: { previous: ['0', '0'] } } } } };
  const client = {
    getBlockNumber: async () => 1n,
    getCode: async () => (options.absent ? '0x' : '0x1234'),
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === 'owner' ? (options.wrongOwner ? address : owner) : [10n, 20n],
  } as unknown as PublicClient;
  return { variables, client };
}

test('owner call preparation reads live pricing and verifies the owner', async () => {
  const { variables, client } = fixture();
  await prepareOwnerCallInputs(variables, spec, [call], client, null);
  assert.deepEqual(variables.bridges.dai.flowPricing.flow0.previous, ['10', '20']);
  const invalid = fixture({ wrongOwner: true });
  await assert.rejects(prepareOwnerCallInputs(invalid.variables, spec, [call], invalid.client, null), /owner differs/);
  const fresh = fixture({ absent: true });
  await prepareOwnerCallInputs(fresh.variables, spec, [call], fresh.client, null);
  assert.deepEqual(fresh.variables.bridges.dai.flowPricing.flow0.previous, ['0', '0']);
});

test('an interrupted owner call keeps its saved before value when live pricing has changed', async () => {
  const { variables, client } = fixture();
  const unfinished = { resources: [{ ...call, before: { expected: ['3', '4'] } }] } as unknown as Plan;
  await prepareOwnerCallInputs(variables, spec, [call], client, unfinished);
  assert.deepEqual(variables.bridges.dai.flowPricing.flow0.previous, ['3', '4']);
  const other = fixture();
  const unrelated = { resources: [{ ...call, address: owner, before: { expected: ['3', '4'] } }] } as unknown as Plan;
  await prepareOwnerCallInputs(other.variables, spec, [call], other.client, unrelated);
  assert.deepEqual(other.variables.bridges.dai.flowPricing.flow0.previous, ['10', '20']);
});
