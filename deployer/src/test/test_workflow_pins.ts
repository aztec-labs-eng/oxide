import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const workflowDirectory = fileURLToPath(new URL('../../../.github/workflows/', import.meta.url));
const workflows = readdirSync(workflowDirectory).map(file => ({
  file,
  text: readFileSync(path.join(workflowDirectory, file), 'utf8'),
}));

// The deploy tooling and scripts run `cast`, whose output differs between Foundry releases, so every job that
// installs Foundry installs the same release.
test('every workflow installs one pinned Foundry release', () => {
  const versions = new Set<string>();
  for (const { file, text } of workflows) {
    const steps = text.match(/foundry-rs\/foundry-toolchain/g)?.length ?? 0;
    const pinned = [
      ...text.matchAll(/uses: foundry-rs\/foundry-toolchain@[0-9a-f]{40} # v1\.\S+\n\s+with:\n\s+version: (\S+)\n/g),
    ];
    assert.equal(pinned.length, steps, `${file} installs Foundry without a version`);
    for (const [, version] of pinned) {
      assert.match(version!, /^v[0-9]+\.[0-9]+\.[0-9]+$/, `${file} pins Foundry to a moving version`);
      versions.add(version!);
    }
  }
  assert.equal(versions.size, 1, `workflows pin Foundry releases [${[...versions].join(', ')}], not one`);
});

test('composition receives the bridges of the root and the fleet, and nothing of the app', () => {
  const compose = readFileSync(path.join(workflowDirectory, 'deployment-compose.yml'), 'utf8');
  const pipeline = readFileSync(path.join(workflowDirectory, 'deploy-oxide.yml'), 'utf8');
  const block = pipeline.split('  compose:\n')[1]?.split(/\n  [a-z_]+:\n/)[0];
  assert.match(block ?? '', /needs: \[[^\]]*root/);
  assert.match(block ?? '', /deployment_type: oxide-bridge/);
  assert.match(block ?? '', /bridge_references: \$\{\{ needs\.root\.outputs\.bridge_refs \}\}/);
  assert.match(compose, /flags=\(--fleet "\$refs_dir\/fleet\.json"\)/);
  assert.match(compose, /flags\+=\(--bridges "\$refs_dir\/bridges\.json"\)/);
  for (const text of [compose, pipeline])
    assert.doesNotMatch(
      text,
      /channel|accounts|name_core|forwarding_table|operator|feature|smoke|relayer_reference|oxide-app/i,
    );
});

test('the root drift check plans through root_drift.sh, applies nothing and keeps no plan file', () => {
  const drift = readFileSync(path.join(workflowDirectory, 'root-drift.yml'), 'utf8');
  assert.match(drift, /infra\/root\/scripts\/root_drift\.sh "\$TARGET_ENVIRONMENT"/);
  assert.doesNotMatch(drift, /(^|run:)\s*terraform\s|root_terraform\.sh\s+\S+\s+(?!init\b)|-out[= ]|upload-artifact/m);
});
