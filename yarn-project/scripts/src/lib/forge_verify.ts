import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';

import { FORGE } from '../deploy/foundry.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');

/**
 * Run `forge verify-contract` for one target, best-effort (a failure warns rather than aborts). Library-linked
 * contracts pass every linked library via `libraries` (`<path>:<name>:<address>` entries) — persisted addresses,
 * because `--guess-constructor-args`'s strict local bytecode match rejects link-patched code.
 */
export function forgeVerify(
  forgeEnv: NodeJS.ProcessEnv,
  chainId: string,
  address: string,
  source: string,
  opts: { ctorArgs?: Hex; libraries?: string[] } = {},
): void {
  const args = ['verify-contract', address, source, '--chain', chainId, '--rpc-url', 'l1', '--watch'];
  for (const library of opts.libraries ?? []) {
    args.push('--libraries', library);
  }
  if (opts.ctorArgs) {
    args.push('--constructor-args', opts.ctorArgs);
  }
  try {
    execFileSync(FORGE, args, { cwd: L1_DIR, env: forgeEnv, stdio: 'inherit' });
  } catch {
    console.error(`  WARNING: verification of ${source} @ ${address} did not complete.`);
  }
}
