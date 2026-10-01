#!/usr/bin/env node
// Run a local command with the core deployment inputs from SSM and temporary Portal-owner keystore files.
//   TARGET_ENVIRONMENT=dev [STACK_ID=brg-...] node infra/root/scripts/with_deploy_env.mjs -- COMMAND [ARGS...]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkAccount, checkStackId, resolve } from './deploy_env.mjs';

const [separator, command, ...args] = process.argv.slice(2);
if (separator !== '--' || !command) {
  throw new Error('Usage: TARGET_ENVIRONMENT=ENV node infra/root/scripts/with_deploy_env.mjs -- COMMAND [ARGS...]');
}

const names = [
  'L1_RPC_URL', 'AZTEC_NODE_URL', 'AZTEC_NODE_API_KEY', 'L1_DEPLOYER_PRIVATE_KEY', 'L2_DEPLOYER_SECRET',
  'CORE_CLAIM_FPC_PASSWORD_HASH', 'PORTAL_OWNER_KEYSTORE_JSON', 'PORTAL_OWNER_KEYSTORE_PASSWORD',
];
const environment = process.env.TARGET_ENVIRONMENT;
checkAccount(environment);
const loaded = resolve(environment, checkStackId(process.env.STACK_ID), names);
const value = name => loaded.get(name).value;

const childEnv = {
  ...process.env,
  ...Object.fromEntries(names.map(name => [name, value(name)])),
  DEPLOYER_PRIVATE_KEY: value('L1_DEPLOYER_PRIVATE_KEY'),
  AZTEC_DEPLOYER_SECRET: value('L2_DEPLOYER_SECRET'),
  OWNER_KEYSTORE_JSON: value('PORTAL_OWNER_KEYSTORE_JSON'),
  OWNER_KEYSTORE_PASSWORD: value('PORTAL_OWNER_KEYSTORE_PASSWORD'),
};
const temporary = mkdtempSync(join(tmpdir(), 'oxide-deploy-env-'));
const keystore = join(temporary, 'owner.json');
const password = join(temporary, 'owner-password');
let child;
try {
  writeFileSync(keystore, value('PORTAL_OWNER_KEYSTORE_JSON'), { mode: 0o600 });
  writeFileSync(password, value('PORTAL_OWNER_KEYSTORE_PASSWORD'), { mode: 0o600 });
  childEnv.OWNER_KEYSTORE = keystore;
  childEnv.OWNER_KEYSTORE_PASSWORD_FILE = password;
  child = spawnSync(command, args, { env: childEnv, stdio: 'inherit' });
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
if (child.error) throw child.error;
if (child.signal) process.kill(process.pid, child.signal);
process.exitCode = child.status ?? 1;
