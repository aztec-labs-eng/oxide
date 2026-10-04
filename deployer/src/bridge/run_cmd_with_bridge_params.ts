// Run a local command with the bridge deployment inputs and temporary Portal-owner keystore files.
//   TARGET_ENVIRONMENT=dev [UNIT_ID=brg-...] corepack yarn deploy run_cmd_with_bridge_params -- COMMAND [ARGS...]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkAccount, checkUnitId, resolve } from '../lib/aws_param_helpers.js';

export function runCmdWithBridgeParams(argv: string[]): void {
  const [separator, command, ...args] = argv;
  if (separator !== '--' || !command) {
    throw new Error(
      'Usage: TARGET_ENVIRONMENT=ENV corepack yarn deploy run_cmd_with_bridge_params -- COMMAND [ARGS...]',
    );
  }

  const names = [
    'L1_RPC_URL',
    'AZTEC_NODE_URL',
    'AZTEC_NODE_API_KEY',
    'L1_DEPLOYER_PRIVATE_KEY',
    'L2_DEPLOYER_SECRET',
    'BRIDGE_CLAIM_FPC_PASSWORD_HASH',
    'PORTAL_OWNER_KEYSTORE_JSON',
    'PORTAL_OWNER_KEYSTORE_PASSWORD',
  ];
  const environment = process.env.TARGET_ENVIRONMENT ?? '';
  checkAccount(environment);
  const loaded = resolve(environment, checkUnitId(process.env.UNIT_ID), names);
  const value = (name: string): string => {
    const found = loaded.get(name);
    if (!found) throw new Error(`Missing deployment input: ${name}`);
    return found.value;
  };

  const childEnv: NodeJS.ProcessEnv = {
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
  let child: ReturnType<typeof spawnSync>;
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
}
