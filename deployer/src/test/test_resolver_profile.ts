import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { root } from '../lib/commands.js';
import { parseResolver, resolverProfile } from '../lib/environment.js';

test('the resolver block gives the runtime root its gateway concurrency', () => {
  assert.deepEqual(parseResolver({ gatewayReservedConcurrency: 250, gatewayProvisionedConcurrency: 1 }, 'x'), {
    runtime: { gateway_reserved_concurrency: 250, gateway_provisioned_concurrency: 1 },
  });
  assert.deepEqual(parseResolver({ gatewayReservedConcurrency: 1, gatewayProvisionedConcurrency: 0 }, 'x').runtime, {
    gateway_reserved_concurrency: 1,
    gateway_provisioned_concurrency: 0,
  });
});

test('the resolver block refuses absent, unknown and impossible values', () => {
  for (const [value, message] of [
    [undefined, /x must be an object/],
    [{ gatewayReservedConcurrency: 250 }, /gatewayProvisionedConcurrency must be a whole number of at least 0/],
    [{ gatewayProvisionedConcurrency: 1 }, /gatewayReservedConcurrency must be a whole number of at least 1/],
    [{ gatewayReservedConcurrency: 0, gatewayProvisionedConcurrency: 0 }, /gatewayReservedConcurrency must be/],
    [{ gatewayReservedConcurrency: 2.5, gatewayProvisionedConcurrency: 0 }, /gatewayReservedConcurrency must be/],
    [{ gatewayReservedConcurrency: '250', gatewayProvisionedConcurrency: 0 }, /gatewayReservedConcurrency must be/],
    [{ gatewayReservedConcurrency: 250, gatewayProvisionedConcurrency: -1 }, /gatewayProvisionedConcurrency must be/],
    [{ gatewayReservedConcurrency: 250, gatewayProvisionedConcurrency: 1, reserved: 2 }, /unknown fields: reserved/],
  ] as const) {
    assert.throws(() => parseResolver(value, 'x'), message);
  }
});

test('prod reserves 250 gateway executions and keeps one warm', () => {
  assert.deepEqual(resolverProfile('v6-prod').runtime, {
    gateway_reserved_concurrency: 250,
    gateway_provisioned_concurrency: 1,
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
