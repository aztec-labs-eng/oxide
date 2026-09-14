import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CAST } from './foundry.js';

export interface DeployerKeystore {
  keystoreFile: string;
  passwordFile: string;
  /** The deployer EOA address. */
  address: string;
  /** Wipe the temp keystore dir. The caller owns this (call it in a `finally`). */
  cleanup: () => void;
}

/**
 * Import the deployer key into a password-protected forge keystore under a 0600 temp dir, so the
 * forge broadcast authenticates with `--keystore` instead of the key on argv. Nothing sensitive
 * lands in shell history or durable disk; the key is in `cast wallet import`'s argv only for the
 * sub-second import. The caller must call `cleanup()` to remove the temp dir.
 */
export function importDeployerKeystore(privateKey: string): DeployerKeystore {
  const workdir = mkdtempSync(join(tmpdir(), 'oxide-ks-'));
  chmodSync(workdir, 0o700);

  const password = randomBytes(24).toString('hex');
  const passwordFile = join(workdir, 'pw');
  writeFileSync(passwordFile, password, { mode: 0o600 });

  const keystoreDir = join(workdir, 'ks');
  execFileSync(
    CAST,
    ['wallet', 'import', '--private-key', privateKey, '--keystore-dir', keystoreDir, 'oxide-deployer'],
    { env: { ...process.env, CAST_UNSAFE_PASSWORD: password }, stdio: ['ignore', 'ignore', 'inherit'] },
  );

  const keystoreFile = join(keystoreDir, 'oxide-deployer');
  const address = execFileSync(CAST, ['wallet', 'address', '--keystore', keystoreFile, '--password-file', passwordFile])
    .toString()
    .trim();

  return {
    keystoreFile,
    passwordFile,
    address,
    cleanup: () => rmSync(workdir, { recursive: true, force: true }),
  };
}
