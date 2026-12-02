import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const loader = path.join(root, 'deployer/dist/cli.js');
const wrapper = path.join(root, 'deployer/bash/shared/load_deploy_env.sh');
const prefix = '/oxide/dev/deploy';

const fakeAws = `#!/usr/bin/env bash
case "$1 $2" in
  'sts get-caller-identity') jq -n --arg account "$FAKE_ACCOUNT" '{Account: $account}' ;;
  'ssm get-parameter')
    shift 2
    while [[ $# -gt 0 ]]; do
      if [[ $1 == --name ]]; then path=$2; break; fi
      shift
    done
    jq -e --arg path "$path" '.[$path] | select(.) | {Parameter: .}' "$FAKE_SSM" ||
      { echo ParameterNotFound >&2; exit 254; } ;;
  'secretsmanager get-secret-value')
    shift 2
    while [[ $# -gt 0 ]]; do
      if [[ $1 == --secret-id ]]; then name=$2; break; fi
      shift
    done
    jq -e --arg name "$name" '.[$name] | select(.) | {SecretString: .}' "$FAKE_SECRETS" ||
      { echo ResourceNotFoundException >&2; exit 254; } ;;
  *) exit 2 ;;
esac
`;

const directory = mkdtempSync(path.join(os.tmpdir(), 'deploy-env-v2-'));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(path.join(directory, 'aws'), fakeAws);
chmodSync(path.join(directory, 'aws'), 0o755);
const ssm = path.join(directory, 'ssm.json');
const secrets = path.join(directory, 'secrets.json');
const keystore = '{\n  "address": "abc",\n  "crypto": "secret"\n}';
writeFileSync(
  ssm,
  JSON.stringify({
    [`${prefix}/AZTEC_NODE_URL`]: { Value: 'https://node.invalid', Type: 'String' },
    [`${prefix}/RELEASE_BUCKET`]: { Value: 'releases-bucket', Type: 'String' },
    [`${prefix}/PORTAL_OWNER`]: { Value: '0x1111111111111111111111111111111111111111', Type: 'String' },
    [`${prefix}/L2_DEPLOYER_SECRET`]: { Value: 'wrong-store', Type: 'SecureString' },
    [`${prefix}/L1_DEPLOYERS`]: { Value: 'REPLACE_ME', Type: 'String' },
  }),
);
writeFileSync(
  secrets,
  JSON.stringify({
    'oxide/dev/shared/l1-rpc-url': 'https://l1.invalid/key',
    'oxide/dev/shared/l1-verification-rpc-url': 'https://verification.invalid/key',
    'oxide/dev/shared/aztec-node-api-key': 'api%key',
    'oxide/dev/shared/portal-owner-keystore': JSON.stringify({ keystore, password: 'password' }),
    'oxide-tee-dev-flt-v9/registrar/l1-private-key': 'unit-key',
  }),
);
const baseEnv = {
  PATH: `${directory}:${process.env.PATH}`,
  HOME: directory,
  FAKE_SSM: ssm,
  FAKE_SECRETS: secrets,
  FAKE_ACCOUNT: '537528034684',
  TARGET_ENVIRONMENT: 'dev',
};
const load = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', [loader, 'load_aws_params', ...args], { encoding: 'utf8', env: { ...baseEnv, ...env } });
const source = (args: string[], names: string[], env: Record<string, string> = {}) =>
  spawnSync(
    'bash',
    [
      '-c',
      `
    set -euo pipefail
    source "$0" "$@"
    jq -n '$ENV | {${names.map(name => `${name}: .${name}`).join(', ')}}'
  `,
      wrapper,
      ...args,
    ],
    { encoding: 'utf8', env: { ...baseEnv, ...env } },
  );

test('the loader resolves shared references, unit identities, and JSON fields', () => {
  const names = [
    'REGISTRAR_L1_RPC_URL',
    'REGISTRAR_L1_PRIVATE_KEY',
    'REGISTRAR_AZTEC_NODE_URL',
    'NAME_OWNER',
    'NAME_OWNER_KEYSTORE_JSON',
  ];
  const result = source(names, names, { UNIT_ID: 'flt-v9' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    REGISTRAR_L1_RPC_URL: 'https://l1.invalid/key',
    REGISTRAR_L1_PRIVATE_KEY: 'unit-key',
    REGISTRAR_AZTEC_NODE_URL: 'https://node.invalid',
    NAME_OWNER: '0x1111111111111111111111111111111111111111',
    NAME_OWNER_KEYSTORE_JSON: keystore,
  });
  assert.match(result.stderr, /oxide-tee-dev-flt-v9\/registrar\/l1-private-key/);
  assert.match(result.stderr, /oxide\/dev\/shared\/l1-rpc-url/);
});

test('the domain owner and the resolver operator fall back to the name owner and its keystore', () => {
  const names = [
    'DOMAIN_OWNER',
    'DOMAIN_OWNER_KEYSTORE_JSON',
    'RESOLVER_OPERATOR',
    'RESOLVER_OPERATOR_KEYSTORE_JSON',
    'RESOLVER_OPERATOR_KEYSTORE_PASSWORD',
  ];
  const result = source(names, names);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    DOMAIN_OWNER: '0x1111111111111111111111111111111111111111',
    DOMAIN_OWNER_KEYSTORE_JSON: keystore,
    RESOLVER_OPERATOR: '0x1111111111111111111111111111111111111111',
    RESOLVER_OPERATOR_KEYSTORE_JSON: keystore,
    RESOLVER_OPERATOR_KEYSTORE_PASSWORD: 'password',
  });
});

test('unit credentials require their own ID and never use an environment fallback', () => {
  const withoutId = load(['REGISTRAR_L1_PRIVATE_KEY']);
  assert.equal(withoutId.status, 1);
  assert.match(withoutId.stderr, /needs UNIT_ID/);
  const missingUnit = load(['REGISTRAR_L1_PRIVATE_KEY'], { UNIT_ID: 'flt-v8' });
  assert.equal(missingUnit.status, 1);
  assert.match(missingUnit.stderr, /Missing deployment input: REGISTRAR_L1_PRIVATE_KEY/);
});

test('Terraform vars use SSM; secrets use Secrets Manager and are masked in GitHub mode', () => {
  const githubEnv = path.join(directory, 'github-env');
  writeFileSync(githubEnv, '');
  const result = load(
    [
      '--github-env',
      'RELEASE_BUCKET',
      'AZTEC_NODE_API_KEY',
      'ETH_VERIFICATION_RPC_URL=L1_VERIFICATION_RPC_URL',
      'OWNER=PORTAL_OWNER_KEYSTORE_JSON',
    ],
    { GITHUB_ENV: githubEnv },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /::add-mask::api%25key/);
  assert.match(result.stdout, /::add-mask::https:\/\/verification.invalid\/key/);
  assert.ok(!result.stdout.includes('releases-bucket'));
  const written = readFileSync(githubEnv, 'utf8');
  assert.match(written, /RELEASE_BUCKET<<EOF_/);
  assert.match(written, /ETH_VERIFICATION_RPC_URL<<EOF_/);
  assert.match(written, /OWNER<<EOF_/);
  assert.match(written, /"crypto": "secret"/);
});

test('missing, placeholder, and unknown inputs fail; optional vars stay unset', () => {
  assert.match(load(['DEPLOYMENT_MAX_SPEND_WEI']).stderr, /Missing deployment input: DEPLOYMENT_MAX_SPEND_WEI/);
  assert.match(load(['L1_DEPLOYERS']).stderr, /empty or placeholder/);
  assert.match(load(['NOT_IN_CATALOG']).stderr, /Unknown deployment input/);
  assert.match(load(['L1_RPC_URL'], { FAKE_ACCOUNT: '111111111111' }).stderr, /expected 537528034684/);
  const optional = load(['ALERTS_ONCALL_SNS_URL']);
  assert.equal(optional.status, 0, optional.stderr);
  assert.equal(optional.stdout.trim(), '');
});
