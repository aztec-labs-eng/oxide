import { describe, expect, it } from '@jest/globals';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Deployable, deployConfigFor } from './infra_config.js';

const DEPLOYABLES: Deployable[] = ['world', 'protocol', 'resolver', 'relayer'];
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

describe('infra/<deployable>/deploy.yaml', () => {
  const configs = DEPLOYABLES.map(deployConfigFor);

  it('keeps environment placement out of tree topology manifests', () => {
    for (const config of configs) {
      expect(config).not.toHaveProperty('environments');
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
