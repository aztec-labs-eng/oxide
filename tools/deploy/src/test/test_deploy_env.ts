import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const loader = path.join(root, 'infra/root/scripts/load_env.mjs');
const wrapper = path.join(root, 'tools/deploy/bash/shared/load_deploy_env.sh');
const prefix = '/oxide/dev/deploy';

// A stand-in AWS CLI: STS answers FAKE_ACCOUNT, SSM reads parameters from FAKE_SSM.
const fakeAws = `#!/usr/bin/env bash
case "$1 $2" in
  'sts get-caller-identity') jq -n --arg account "$FAKE_ACCOUNT" '{Account: $account}' ;;
  'ssm get-parameters')
    shift 2
    names=()
    while [[ $# -gt 0 ]]; do
      if [[ $1 == --names ]]; then
        shift
        while [[ $# -gt 0 && $1 != --* ]]; do names+=("$1"); shift; done
      else
        shift
      fi
    done
    jq '[$ARGS.positional[] as $name | (.[$name] // empty) + {Name: $name}] | {Parameters: .}' \\
      "$FAKE_SSM" --args "\${names[@]}" ;;
  *) exit 2 ;;
esac
`;

const directory = mkdtempSync(path.join(os.tmpdir(), 'deploy-env-'));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(path.join(directory, 'aws'), fakeAws);
chmodSync(path.join(directory, 'aws'), 0o755);

const keystore = '{\n  "address": "abc",\n  "crypto": "it\'s secret"\n}';
const store: Record<string, { Value: string; Type: string }> = {
  [`${prefix}/L1_RPC_URL`]: { Value: 'https://l1.invalid/key', Type: 'SecureString' },
  [`${prefix}/AZTEC_NODE_URL`]: { Value: 'https://node.invalid', Type: 'String' },
  [`${prefix}/RELEASE_BUCKET`]: { Value: 'releases-bucket', Type: 'String' },
  [`${prefix}/UNLISTED_SECRET`]: { Value: 'opaque-secret', Type: 'SecureString' },
  [`${prefix}/AZTEC_NODE_API_KEY`]: { Value: 'api%key', Type: 'SecureString' },
  [`${prefix}/RESOLVER_PRIVATE_KEY`]: { Value: 'environment-key', Type: 'SecureString' },
  [`${prefix}/ns-v9/RESOLVER_PRIVATE_KEY`]: { Value: 'stack-key', Type: 'SecureString' },
  [`${prefix}/sky-v2/RESOLVER_PRIVATE_KEY`]: { Value: 'custom-stack-key', Type: 'SecureString' },
  [`${prefix}/PORTAL_OWNER`]: { Value: '0x1111111111111111111111111111111111111111', Type: 'String' },
  [`${prefix}/PORTAL_OWNER_KEYSTORE_JSON`]: { Value: keystore, Type: 'SecureString' },
  [`${prefix}/L2_DEPLOYER_SECRET`]: { Value: 'leaked', Type: 'String' },
  [`${prefix}/RESOLVER_SDN_URL`]: { Value: 'REPLACE_ME', Type: 'String' },
};
const ssm = path.join(directory, 'ssm.json');
writeFileSync(ssm, JSON.stringify(store));

const baseEnv = {
  PATH: `${directory}:${process.env.PATH}`, HOME: directory, FAKE_SSM: ssm, FAKE_ACCOUNT: '537528034684',
  TARGET_ENVIRONMENT: 'dev',
};
const load = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', [loader, ...args], { encoding: 'utf8', env: { ...baseEnv, ...env } });
// Source the wrapper in bash and print the named variables as JSON.
const source = (args: string[], names: string[], env: Record<string, string> = {}) => spawnSync('bash', ['-c', `
  set -euo pipefail
  source "$0" "$@"
  jq -n '$ENV | {${names.map(name => `${name}: .${name}`).join(', ')}}'
`, wrapper, ...args], { encoding: 'utf8', env: { ...baseEnv, ...env } });

test('workflow mappings use shared connections while unit identities and defaults still resolve', () => {
  const result = source(
    ['ETH_RPC_URL=L1_RPC_URL', 'RESOLVER_L1_RPC_URL=L1_RPC_URL', 'RESOLVER_PRIVATE_KEY',
      'RESOLVER_AZTEC_NODE_URL=AZTEC_NODE_URL', 'RESOLVER_AZTEC_NODE_API_KEY=AZTEC_NODE_API_KEY',
      'NAME_STACK_OWNER', 'PORTAL_OWNER_KEYSTORE_JSON'],
    ['ETH_RPC_URL', 'RESOLVER_L1_RPC_URL', 'RESOLVER_PRIVATE_KEY', 'RESOLVER_AZTEC_NODE_URL',
      'RESOLVER_AZTEC_NODE_API_KEY', 'NAME_STACK_OWNER', 'PORTAL_OWNER_KEYSTORE_JSON'],
    { STACK_ID: 'ns-v9' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ETH_RPC_URL: 'https://l1.invalid/key',
    RESOLVER_L1_RPC_URL: 'https://l1.invalid/key',
    RESOLVER_PRIVATE_KEY: 'stack-key',
    RESOLVER_AZTEC_NODE_URL: 'https://node.invalid',
    RESOLVER_AZTEC_NODE_API_KEY: 'api%key',
    NAME_STACK_OWNER: '0x1111111111111111111111111111111111111111',
    PORTAL_OWNER_KEYSTORE_JSON: keystore,
  });
  assert.match(result.stderr, /RESOLVER_PRIVATE_KEY: ns-v9\/RESOLVER_PRIVATE_KEY/);
  assert.match(result.stderr, /RESOLVER_L1_RPC_URL: L1_RPC_URL/);
  assert.match(result.stderr, /NAME_STACK_OWNER: PORTAL_OWNER/);

  const custom = source(['RESOLVER_PRIVATE_KEY'], ['RESOLVER_PRIVATE_KEY'], { STACK_ID: 'sky-v2' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.deepEqual(JSON.parse(custom.stdout), { RESOLVER_PRIVATE_KEY: 'custom-stack-key' });

  const withoutStack = source(['RESOLVER_PRIVATE_KEY', 'RESOLVER_AZTEC_NODE_URL=AZTEC_NODE_URL'],
    ['RESOLVER_PRIVATE_KEY', 'RESOLVER_AZTEC_NODE_URL']);
  assert.equal(withoutStack.status, 0, withoutStack.stderr);
  assert.deepEqual(JSON.parse(withoutStack.stdout),
    { RESOLVER_PRIVATE_KEY: 'environment-key', RESOLVER_AZTEC_NODE_URL: 'https://node.invalid' });
});

test('Terraform-owned settings load directly from SSM without catalog entries', () => {
  const result = load(['RELEASE_BUCKET']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "export RELEASE_BUCKET='releases-bucket'");

  const secure = load(['UNLISTED_SECRET'], { GITHUB_ACTIONS: 'true' });
  assert.equal(secure.status, 0, secure.stderr);
  assert.match(secure.stdout, /::add-mask::opaque-secret/);
});

test('GitHub mode masks only secrets and writes multi-line values to GITHUB_ENV', () => {
  const githubEnv = path.join(directory, 'github-env');
  writeFileSync(githubEnv, '');
  const result = load(['--github-env', 'AZTEC_NODE_URL', 'AZTEC_NODE_API_KEY', 'OWNER=PORTAL_OWNER_KEYSTORE_JSON'],
    { GITHUB_ENV: githubEnv });
  assert.equal(result.status, 0, result.stderr);
  const masks = result.stdout.trim().split('\n');
  assert.ok(masks.includes('::add-mask::api%25key'));
  assert.ok(masks.includes('::add-mask::"crypto": "it\'s secret"'));
  assert.ok(!result.stdout.includes('node.invalid'));
  const written = readFileSync(githubEnv, 'utf8');
  const entries = [...written.matchAll(/^([A-Z_]+)<<(EOF_[0-9a-f]+)\n([\s\S]*?)\n\2$/gm)]
    .map(match => [match[1], match[3]]);
  assert.deepEqual(Object.fromEntries(entries),
    { AZTEC_NODE_URL: 'https://node.invalid', AZTEC_NODE_API_KEY: 'api%key', OWNER: keystore });
});

test('shell mode registers masks when running in GitHub Actions', () => {
  const result = load(['AZTEC_NODE_API_KEY'], { GITHUB_ACTIONS: 'true' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^printf '%s\\n' '::add-mask::api%25key'$/m);
  assert.match(result.stdout, /^export AZTEC_NODE_API_KEY='api%key'$/m);
});

test('missing and unsafe inputs are rejected; optional ones are skipped', () => {
  const missing = load(['CORE_MAX_SPEND_WEI']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing deployment inputs in SSM for environment dev: CORE_MAX_SPEND_WEI/);

  const optional = load(['RELAYER_ALLOW_UNPROFITABLE', 'AZTEC_NODE_URL']);
  assert.equal(optional.status, 0, optional.stderr);
  assert.equal(optional.stdout.trim(), "export AZTEC_NODE_URL='https://node.invalid'");

  assert.match(load(['L2_DEPLOYER_SECRET']).stderr, /holds a secret but is not a SecureString/);
  assert.match(load(['RESOLVER_SDN_URL']).stderr, /is still a placeholder/);
  assert.match(load(['NOT_IN_CATALOG']).stderr, /Missing deployment inputs in SSM for environment dev: NOT_IN_CATALOG/);
  assert.match(load(['L1_RPC_URL'], { FAKE_ACCOUNT: '111111111111' }).stderr, /expected 537528034684/);
  assert.match(load(['L1_RPC_URL'], { STACK_ID: 'Bad Stack' }).stderr, /Invalid STACK_ID/);
  assert.match(load(['L1_RPC_URL'], { TARGET_ENVIRONMENT: 'prod' }).stderr, /no environment prod/);
});

test('a failed load stops a sourcing script', () => {
  const result = spawnSync('bash', ['-c', 'set -e; source "$0" NOT_IN_CATALOG; echo continued', wrapper],
    { encoding: 'utf8', env: baseEnv });
  assert.notEqual(result.status, 0);
  assert.ok(!result.stdout.includes('continued'));
});
