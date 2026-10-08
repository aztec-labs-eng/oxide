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
    const pinned = [...text.matchAll(/uses: foundry-rs\/foundry-toolchain@v1\n\s+with:\n\s+version: (\S+)\n/g)];
    assert.equal(pinned.length, steps, `${file} installs Foundry without a version`);
    for (const [, version] of pinned) {
      assert.match(version!, /^v[0-9]+\.[0-9]+\.[0-9]+$/, `${file} pins Foundry to a moving version`);
      versions.add(version!);
    }
  }
  assert.equal(versions.size, 1, `workflows pin Foundry releases [${[...versions].join(', ')}], not one`);
});

test('plan and publish hand off the channel, while smoke receives the selected serving relayer', () => {
  const compose = readFileSync(path.join(workflowDirectory, 'deployment-compose.yml'), 'utf8');
  const pipeline = readFileSync(path.join(workflowDirectory, 'deploy-oxide.yml'), 'utf8');
  for (const job of ['compose_plan', 'compose_publish']) {
    const block = pipeline.split(`  ${job}:\n`)[1]?.split(/\n  [a-z_]+:\n/)[0];
    assert.match(block ?? '', /needs: \[[^\]]*channel/);
    assert.match(block ?? '', /channel_reference: \$\{\{ needs\.channel\.outputs\.ref \}\}/);
  }
  assert.match(compose, /refs=\("\$RUNNER_TEMP\/compose\/refs\/bridge\.json" "\$RUNNER_TEMP\/compose\/refs\/fleet\.json"\)/);
  assert.match(compose, /refs\+=\("\$RUNNER_TEMP\/compose\/refs\/channel\.json"\)/);
  assert.match(compose, /CHANNEL_REFERENCE is required for oxide-full/);
  assert.match(compose, /serving-relayer\.json/);
  assert.match(compose, /"\$RUNNER_TEMP\/compose\/smoke" "\$\{relayer\[@\]\}"/);
  assert.doesNotMatch(compose, /relayer_reference|RELAYER_REFERENCE|refs\/relayer\.json/);
});
