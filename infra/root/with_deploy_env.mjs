#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const [separator, command, ...args] = process.argv.slice(2);
if (separator !== '--' || !command) {
  throw new Error('Usage: node infra/root/with_deploy_env.mjs -- COMMAND [ARGS...]');
}

const manifest = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'env.json'), 'utf8'));
const profile = process.env.AWS_PROFILE ? ['--profile', process.env.AWS_PROFILE] : [];
const aws = args => JSON.parse(execFileSync('aws', [
  ...args, ...profile, '--region', manifest.region, '--output', 'json', '--no-cli-pager',
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));

const identity = aws(['sts', 'get-caller-identity']);
if (identity.Account !== manifest.accountId) {
  throw new Error(`AWS account ${identity.Account} differs from env.json account ${manifest.accountId}`);
}

const parameterNames = manifest.entries.flatMap(entry => entry.parameters ?? [entry.parameter]);
if (parameterNames.length > 10 || new Set(parameterNames).size !== parameterNames.length) {
  throw new Error('env.json must contain at most 10 distinct parameters');
}
const paths = parameterNames.map(name => `${manifest.prefix}/${name}`);
const result = aws(['ssm', 'get-parameters', '--names', ...paths, '--with-decryption']);
if (result.InvalidParameters?.length || result.Parameters?.length !== paths.length) {
  throw new Error(`Missing SSM deployment parameters: ${(result.InvalidParameters ?? []).join(', ')}`);
}
const values = Object.fromEntries(result.Parameters.map(parameter => [
  parameter.Name.slice(manifest.prefix.length + 1), parameter.Value,
]));
for (const name of parameterNames) {
  if (!values[name]) throw new Error(`Empty SSM deployment parameter: ${name}`);
}
for (const name of ['CORE_L1_RPC_URL', 'CORE_AZTEC_NODE_URL']) {
  if (values[name].startsWith('REPLACE_')) throw new Error(`${name} is still a placeholder in SSM`);
}

const childEnv = {
  ...process.env,
  ...values,
  L1_RPC_URL: values.CORE_L1_RPC_URL,
  AZTEC_NODE_URL: values.CORE_AZTEC_NODE_URL,
  AZTEC_NODE_API_KEY: values.CORE_AZTEC_NODE_API_KEY,
  DEPLOYER_PRIVATE_KEY: values.CORE_L1_DEPLOYER_PRIVATE_KEY,
  AZTEC_DEPLOYER_SECRET: values.CORE_L2_DEPLOYER_SECRET,
  OWNER_KEYSTORE_JSON: values.CORE_PORTAL_OWNER_KEYSTORE_JSON,
  OWNER_KEYSTORE_PASSWORD: values.CORE_PORTAL_OWNER_KEYSTORE_PASSWORD,
};
const temporary = mkdtempSync(join(tmpdir(), 'oxide-deploy-env-'));
const keystore = join(temporary, 'owner.json');
const password = join(temporary, 'owner-password');
let child;
try {
  writeFileSync(keystore, values.CORE_PORTAL_OWNER_KEYSTORE_JSON, { mode: 0o600 });
  writeFileSync(password, values.CORE_PORTAL_OWNER_KEYSTORE_PASSWORD, { mode: 0o600 });
  childEnv.OWNER_KEYSTORE = keystore;
  childEnv.OWNER_KEYSTORE_PASSWORD_FILE = password;
  child = spawnSync(command, args, { env: childEnv, stdio: 'inherit' });
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
if (child.error) throw child.error;
if (child.signal) process.kill(process.pid, child.signal);
process.exitCode = child.status ?? 1;
