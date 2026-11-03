import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { contracts } from '../contracts/generate_l1_abis.js';
import { root } from '../lib/commands.js';

test('generate_l1_abis writes every ABI module that the l1-contracts barrel imports', () => {
  const barrel = readFileSync(path.join(root, 'yarn-project/l1-contracts/src/artifacts.ts'), 'utf8');
  const imported = new Set([...barrel.matchAll(/'\.\/abis\/([A-Za-z0-9_]+)\.js'/g)].map(match => match[1]!));
  assert.ok(imported.size > 0, 'the barrel imports no ./abis/<Name>.js module');
  const generated = new Set<string>(contracts);
  assert.deepEqual(
    [...imported].filter(name => !generated.has(name)),
    [],
    'add these names to the contracts list in generate_l1_abis.ts',
  );
});
