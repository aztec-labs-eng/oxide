import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from './config.js';
import { readIndex, writeIndex } from './index_builder.js';

describe('writeIndex', () => {
  it('keeps an index with the same inputs, and rebuilds one of another format', async () => {
    const config = loadConfig(new URL('../fixtures/forge-project/e2e-coverage.config.json', import.meta.url));
    const target = { ...config, index: join(mkdtempSync(join(tmpdir(), 'e2e-coverage-index-')), 'index.json') };
    expect((await writeIndex(target)).built).toBe(true);
    expect((await writeIndex(target)).built).toBe(false);
    writeFileSync(target.index, JSON.stringify({ ...readIndex(target.index), version: 1 }));
    expect((await writeIndex(target)).built).toBe(true);
  });
});
