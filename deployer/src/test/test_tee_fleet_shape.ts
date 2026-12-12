import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { root } from '../lib/commands.js';
import { parseTeeFleet } from '../lib/environment.js';

test('a profile without teeFleet keeps every releases root default', () => {
  assert.deepEqual(parseTeeFleet(undefined, 'dev teeFleet'), {});
});

test('teeFleet passes only the fields it sets', () => {
  assert.deepEqual(parseTeeFleet({ instanceType: 'c5.4xlarge', hosts: 3 }, 'x'), {
    instanceType: 'c5.4xlarge',
    hosts: 3,
  });
  const full = { instanceType: 'm6i.2xlarge', hosts: 2, maxHosts: 4, enclaveCpuCount: 4, enclaveMemoryMiB: 24576 };
  assert.deepEqual(parseTeeFleet(full, 'x'), full);
});

test('teeFleet refuses unknown fields and impossible counts', () => {
  for (const [value, message] of [
    [{ host: 3 }, /unknown fields: host/],
    [{ instanceType: 'C5.4XLARGE' }, /invalid x instanceType/],
    [{ hosts: 0 }, /hosts must be a whole number of at least 2/],
    [{ hosts: 1 }, /hosts must be a whole number of at least 2/],
    [{ maxHosts: 1 }, /maxHosts must be a whole number of at least 2/],
    [{ hosts: 2.5 }, /hosts must be a whole number/],
    [{ hosts: '3' }, /hosts must be a whole number/],
    [{ enclaveCpuCount: 1 }, /enclaveCpuCount must be a whole number of at least 2/],
    [{ enclaveMemoryMiB: 256 }, /enclaveMemoryMiB must be a whole number of at least 512/],
    [{ hosts: 3, maxHosts: 2 }, /maxHosts must be at least hosts/],
    [[], /x must be an object/],
  ] as const) {
    assert.throws(() => parseTeeFleet(value, 'x'), message);
  }
});

test('every checked-in profile has a valid teeFleet', () => {
  const directory = path.join(root, 'environments/profiles');
  for (const file of readdirSync(directory).filter(name => name.endsWith('.json'))) {
    const profile = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
    assert.doesNotThrow(() => parseTeeFleet(profile.teeFleet, `${file} teeFleet`), file);
  }
});
