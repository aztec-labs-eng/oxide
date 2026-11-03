import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { root } from '../lib/commands.js';
import { parseResolver, resolverProfile } from '../lib/environment.js';

const block = { apiRateLimit: 5, apiBurstLimit: 10, gatewayReservedConcurrency: 50, gatewayProvisionedConcurrency: 0 };

test('the resolver block gives the foundation its throttle and the runtime its gateway concurrency', () => {
  assert.deepEqual(parseResolver(block, 'x'), {
    foundation: { api_rate_limit: 5, api_burst_limit: 10 },
    runtime: { gateway_reserved_concurrency: 50, gateway_provisioned_concurrency: 0 },
  });
});

test('the resolver block refuses absent, unknown and impossible values', () => {
  for (const [value, message] of [
    [undefined, /x must be an object/],
    [{ ...block, apiRateLimit: undefined }, /apiRateLimit must be a whole number of at least 1/],
    [{ ...block, apiBurstLimit: 0 }, /apiBurstLimit must be a whole number of at least 1/],
    [{ ...block, gatewayProvisionedConcurrency: undefined }, /gatewayProvisionedConcurrency must be a whole number of at least 0/],
    [{ ...block, gatewayReservedConcurrency: undefined }, /gatewayReservedConcurrency must be a whole number of at least 1/],
    [{ ...block, gatewayReservedConcurrency: 0 }, /gatewayReservedConcurrency must be/],
    [{ ...block, gatewayReservedConcurrency: 2.5 }, /gatewayReservedConcurrency must be/],
    [{ ...block, gatewayReservedConcurrency: '250' }, /gatewayReservedConcurrency must be/],
    [{ ...block, gatewayProvisionedConcurrency: -1 }, /gatewayProvisionedConcurrency must be/],
    [{ ...block, reserved: 2 }, /unknown fields: reserved/],
  ] as const) {
    assert.throws(() => parseResolver(value, 'x'), message);
  }
});

test('prod keeps the API throttle, reserves 250 gateway executions and keeps one warm', () => {
  assert.deepEqual(resolverProfile('v6-prod'), {
    foundation: { api_rate_limit: 25, api_burst_limit: 50 },
    runtime: { gateway_reserved_concurrency: 250, gateway_provisioned_concurrency: 1 },
  });
});

test('every environment with a name-core seed has a valid resolver block', () => {
  const environments = readdirSync(path.join(root, 'environments/profiles'))
    .filter(name => name.endsWith('.json'))
    .map(name => path.basename(name, '.json'))
    .filter(name => existsSync(path.join(root, 'environments/deployments/seeds', name, 'name-cores')));
  assert.ok(environments.includes('v6-prod'));
  for (const environment of environments) assert.doesNotThrow(() => resolverProfile(environment), environment);
});
