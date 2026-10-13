import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { listCatalogObjects } from '../lib/s3_catalog_store.js';
import { fakeAws } from './fixtures.js';

test('S3 catalog listing is scoped to the environment relayer prefix', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-catalog-list-'));
  const before = { PATH: process.env.PATH, FAKE_S3_MAP: process.env.FAKE_S3_MAP };
  try {
    const catalog = fakeAws(directory);
    const relayer = catalog.add('deployments/relayer/rly-a', { stage: 'verified' });
    catalog.setCurrent('deployments/relayer/rly-a', relayer);
    catalog.add('deployments/bridge/brg-a', { stage: 'verified' });
    Object.assign(process.env, catalog.env);
    assert.deepEqual(listCatalogObjects('catalog-bucket', 'dev', 'deployments/relayer/'), [
      relayer.path.slice('oxide-poc/dev/'.length),
      'deployments/relayer/rly-a/current.json',
    ].sort());
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
