import { expect, test } from '@jest/globals';
import * as fs from 'node:fs';

import { DesiredEnvironmentSchema } from './spec.js';

const repo = new URL('../../../../../', import.meta.url);
const staging = JSON.parse(fs.readFileSync(new URL('deployments/staging.json', repo), 'utf8')) as {
  labels: Record<string, { mode: string; relayer?: unknown }>;
};

test('a managed label parses with and without a relayer block', () => {
  const managed = Object.entries(staging.labels).find(([, label]) => label.mode === 'managed')!;
  expect(managed[1].relayer).toBeDefined();
  const withRelayer = DesiredEnvironmentSchema.parse(staging);
  expect(withRelayer.labels[managed[0]]).toHaveProperty('relayer');
  const { relayer: _relayer, ...label } = managed[1];
  const withoutRelayer = DesiredEnvironmentSchema.parse({
    ...staging,
    labels: { ...staging.labels, [managed[0]]: label },
  });
  expect(withoutRelayer.labels[managed[0]]).not.toHaveProperty('relayer');
});
