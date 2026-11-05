import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

function driver(t: TestContext) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'root-terraform-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of [
    'infra/root/scripts/root_terraform.sh',
    'environments/profiles/dev.json',
    'deployer/bash/shared/load_deploy_env.sh',
  ]) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    copyFileSync(path.join(repo, file), path.join(dir, file));
  }
  const profile = JSON.parse(readFileSync(path.join(dir, 'environments/profiles/dev.json'), 'utf8'));
  const config = { bucket: profile.rootStateBucket, key: profile.rootStateKey, region: profile.region };
  mkdirSync(path.join(dir, 'infra/root/.terraform'));
  writeFileSync(path.join(dir, 'infra/root/.terraform/terraform.tfstate'), JSON.stringify({ backend: { type: 's3', config } }));
  const [bin, calls] = ['bin', 'calls'].map(name => path.join(dir, name));
  mkdirSync(bin!);
  const mock = (name: string, body: string) => {
    writeFileSync(path.join(bin!, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(path.join(bin!, name), 0o755);
  };
  mock('terraform', `echo "\${AWS_PROFILE-unset} $2" >> ${calls}`);
  mock('node', `echo "export ALERTS_ONCALL_SNS_URL=https://oncall.invalid/secret"`);
  const run = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync('bash', [path.join(dir, 'infra/root/scripts/root_terraform.sh'), 'dev', ...args], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, ...env },
    });
  return { run, calls: () => readFileSync(calls!, 'utf8').trim().split('\n') };
}

test('root_terraform.sh selects the AWS profile of the environment only when the shell has no AWS credentials', t => {
  const { run, calls } = driver(t);
  const credentials = { AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 'secret' };
  for (const [env, command] of [
    [{}, 'init'],
    [credentials, 'init'],
    [credentials, 'plan'],
    [{ AWS_PROFILE: 'operator' }, 'init'],
  ] as const) {
    const result = run(env, command);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(calls(), ['zkmoney-dev init', 'unset init', 'unset plan', 'operator init']);
});
