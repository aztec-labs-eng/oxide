import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { root } from '../lib/commands.js';
import { parseResolverGateway, resolverGatewayCapacity } from '../lib/environment.js';

test('resolverGateway and its reservedConcurrency are required', () => {
  assert.throws(() => parseResolverGateway(undefined, 'x'), /x must be an object/);
  assert.throws(() => parseResolverGateway({ apiRateLimit: 5 }, 'x'), /reservedConcurrency must be a whole number of at least 1/);
});

test('resolverGateway passes only the fields it sets', () => {
  const full = { reservedConcurrency: 100, provisionedConcurrency: 14, apiRateLimit: 5, apiBurstLimit: 50 };
  assert.deepEqual(parseResolverGateway(full, 'x'), full);
  assert.deepEqual(parseResolverGateway({ reservedConcurrency: 300 }, 'x'), { reservedConcurrency: 300 });
});

test('resolverGateway refuses unknown fields and impossible counts', () => {
  for (const [value, message] of [
    [{ reserved: 3 }, /unknown fields: reserved/],
    [{ reservedConcurrency: 0 }, /reservedConcurrency must be a whole number of at least 1/],
    [{ reservedConcurrency: 2.5 }, /reservedConcurrency must be a whole number/],
    [{ reservedConcurrency: 300, provisionedConcurrency: -1 }, /provisionedConcurrency must be a whole number of at least 0/],
    [{ reservedConcurrency: 300, apiRateLimit: '5' }, /apiRateLimit must be a whole number/],
    [[], /x must be an object/],
  ] as const) {
    assert.throws(() => parseResolverGateway(value, 'x'), message);
  }
});

test('resolverGateway refuses provisioned concurrency above reserved concurrency', () => {
  assert.throws(
    () => parseResolverGateway({ reservedConcurrency: 100, provisionedConcurrency: 101, apiRateLimit: 1 }, 'x'),
    /provisionedConcurrency must be at most reservedConcurrency/,
  );
});

test('resolverGateway refuses an API throttle that admits more resolves than the gateway runs', () => {
  // The default throttle (25/s, burst 50) admits 300 resolves.
  assert.throws(() => parseResolverGateway({ reservedConcurrency: 100 }, 'x'), /admits .* = 300 concurrent resolves/);
  assert.throws(
    () => parseResolverGateway({ reservedConcurrency: 100, apiRateLimit: 6, apiBurstLimit: 50 }, 'x'),
    /= 110 concurrent resolves, more than reservedConcurrency 100/,
  );
});

test('every environment with a name-core seed has a valid resolverGateway', () => {
  const environments = readdirSync(path.join(root, 'environments/profiles'))
    .filter(name => name.endsWith('.json'))
    .map(name => path.basename(name, '.json'))
    .filter(name => existsSync(path.join(root, 'environments/deployments/seeds', name, 'name-cores')));
  assert.ok(environments.includes('v6-prod'));
  for (const environment of environments) assert.doesNotThrow(() => resolverGatewayCapacity(environment), environment);
});

test('v6-prod sizes its resolver gateway for its API throttle', () => {
  assert.deepEqual(resolverGatewayCapacity('v6-prod'), {
    reservedConcurrency: 100,
    provisionedConcurrency: 14,
    apiRateLimit: 5,
    apiBurstLimit: 50,
  });
});
