import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const workflowDirectory = fileURLToPath(new URL('../../../../.github/workflows/', import.meta.url));
const workflows = readdirSync(workflowDirectory).map(file => ({
  file, text: readFileSync(path.join(workflowDirectory, file), 'utf8'),
}));

// The deploy tooling and scripts run `cast`, whose output differs between Foundry releases, so every job that
// installs Foundry installs the same release.
test('every workflow installs one pinned Foundry release', () => {
  const versions = new Set<string>();
  for (const { file, text } of workflows) {
    const steps = text.match(/foundry-rs\/foundry-toolchain/g)?.length ?? 0;
    const pinned = [...text.matchAll(/uses: foundry-rs\/foundry-toolchain@v1\n\s+with:\n\s+version: (\S+)\n/g)];
    assert.equal(pinned.length, steps, `${file} installs Foundry without a version`);
    for (const [, version] of pinned) {
      assert.match(version!, /^v[0-9]+\.[0-9]+\.[0-9]+$/, `${file} pins Foundry to a moving version`);
      versions.add(version!);
    }
  }
  assert.equal(versions.size, 1, `workflows pin Foundry releases [${[...versions].join(', ')}], not one`);
});
