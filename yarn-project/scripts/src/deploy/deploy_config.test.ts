import { describe, expect, it } from '@jest/globals';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Deployable, deployConfigFor } from './infra_config.js';

const DEPLOYABLES: Deployable[] = ['world', 'protocol', 'resolver', 'relayer'];
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

describe('infra/<deployable>/deploy.yaml', () => {
  const configs = DEPLOYABLES.map(deployConfigFor);
  const [protocol, ...rest] = configs.map(config => config.environments);

  it('declares the same environments in every tree', () => {
    for (const environments of rest) {
      expect(Object.keys(environments).sort()).toEqual(Object.keys(protocol!).sort());
    }
  });

  it('keeps account placement aligned until a layer deliberately moves', () => {
    const placement = (environments: typeof protocol) =>
      Object.fromEntries(Object.entries(environments!).map(([name, environment]) => [name, environment.aws]));
    for (const environments of rest) {
      expect(placement(environments)).toEqual(placement(protocol));
    }
  });

  it('declares a bootstrap input mapping for every environment', () => {
    for (const config of configs) {
      for (const environment of Object.values(config.environments)) {
        expect(environment.bootstrap).toBeDefined();
      }
    }
  });

  it('addresses bootstrap roots that exist in the declared layout', () => {
    for (const [index, deployable] of DEPLOYABLES.entries()) {
      const config = configs[index]!;
      for (const stack of config.bootstrap.apply.flatMap(wave => wave.stacks)) {
        const root =
          config.bootstrap.layout === 'flat'
            ? path.join(REPO_ROOT, 'infra', deployable, 'bootstrap')
            : config.bootstrap.layout === 'roots'
              ? path.join(REPO_ROOT, 'infra', deployable, stack)
              : path.join(REPO_ROOT, 'infra', deployable, 'bootstrap', 'stacks', stack);
        expect(existsSync(root)).toBe(true);
      }
    }
  });
});
