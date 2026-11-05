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

test('plan and publish hand off the channel, while smoke receives the selected serving relayer', () => {
  const compose = readFileSync(path.join(workflowDirectory, 'deployment-compose.yml'), 'utf8');
  const pipeline = readFileSync(path.join(workflowDirectory, 'deploy-oxide.yml'), 'utf8');
  for (const job of ['compose_plan', 'compose_publish']) {
    const block = pipeline.split(`  ${job}:\n`)[1]?.split(/\n  [a-z_]+:\n/)[0];
    assert.match(block ?? '', /needs: \[[^\]]*channel/);
    assert.match(block ?? '', /channel_reference: \$\{\{ needs\.channel\.outputs\.ref \}\}/);
  }
  assert.match(compose, /flags=\(--fleet "\$refs_dir\/fleet\.json"\)/);
  assert.match(compose, /flags\+=\(--channel "\$refs_dir\/channel\.json"\)/);
  assert.match(compose, /flags\+=\(--bridges "\$refs_dir\/bridges\.json"\)/);
  assert.match(compose, /CHANNEL_REFERENCE is required for oxide-app/);
  assert.match(compose, /serving-relayer\.json/);
  assert.match(compose, /"\$RUNNER_TEMP\/compose\/smoke" "\$\{relayer\[@\]\}"/);
  assert.doesNotMatch(compose, /relayer_reference|RELAYER_REFERENCE|refs\/relayer\.json/);
});

test('the coordinated workflow supports optional bridge channels and requires one for app entries', () => {
  const pipeline = readFileSync(path.join(workflowDirectory, 'deploy-oxide.yml'), 'utf8');
  const compose = readFileSync(path.join(workflowDirectory, 'deployment-compose.yml'), 'utf8');
  const inputs = JSON.parse(readFileSync(fileURLToPath(new URL('../../../infra/root/env.json', import.meta.url)), 'utf8'));
  assert.match(pipeline, /options: \[oxide-bridge, oxide-app\]/);
  assert.match(pipeline, /channel:\n\s+description: Add an L1-operation channel[\s\S]*?type: boolean/);
  // The channel takes its L2 from the bridge factory, so it runs beside the bridge. A reused bridge factory skips
  // its deploy job, so the channel checks the factory status and the deploy result itself.
  assert.match(
    pipeline,
    /channel:\n\s+name: Set up L1 executor and L2 broadcaster\n\s+if: >-\n\s+\$\{\{ !cancelled\(\) &&\n\s+needs\.bridge_factory_status\.result == 'success' &&\n\s+\(needs\.bridge_factory_status\.outputs\.deploy == 'false' \|\| needs\.bridge_factory\.result == 'success'\) &&\n\s+\(inputs\.deployment_type == 'oxide-app' \|\| inputs\.channel\) \}\}\n\s+needs: \[bridge_factory_status, bridge_factory\]/,
  );
  assert.match(pipeline, /needs\.channel\.result == 'success' \|\| \(needs\.channel\.result == 'skipped'/);
  assert.match(pipeline, /CHANNEL_ENABLED: \$\{\{ inputs\.channel \|\| inputs\.deployment_type == 'oxide-app' \}\}/);
  assert.match(pipeline, /channel: \(if \$channelEnabled == "true" then \$channelId else null end\)/);
  assert.doesNotMatch(pipeline, /oxide-relayed/);
  assert.doesNotMatch(compose, /oxide-relayed|DEPLOYMENT_MIN_RELAYER_BALANCE_WEI/);
  assert.equal(inputs.vars.DEPLOYMENT_MIN_RELAYER_BALANCE_WEI, undefined);
});

test('the root drift check plans through root_drift.sh, applies nothing and keeps no plan file', () => {
  const drift = readFileSync(path.join(workflowDirectory, 'root-drift.yml'), 'utf8');
  assert.match(drift, /run: \|\n\s+set \+e\n\s+infra\/root\/scripts\/root_drift\.sh "\$TARGET_ENVIRONMENT"\n/);
  assert.doesNotMatch(drift, /(^|run:)\s*terraform\s|root_terraform\.sh\s+\S+\s+(?!init\b)|-out[= ]|upload-artifact/m);
});
