import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function materializeWalletTerraform(checkout: string, revision: string, destination: string) {
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('The wallet Terraform source requires a full commit hash.');
  }
  const git = async (args: string[]) =>
    (
      await exec('git', ['--no-replace-objects', '-C', checkout, ...args], {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
      })
    ).stdout;
  await git(['cat-file', '-e', `${revision}^{commit}`]);
  const entries = (await git(['ls-tree', '-z', `${revision}:iac/account-generation`]))
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const match = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(entry);
      if (!match) {
        throw new Error('Invalid wallet Terraform source tree.');
      }
      const [, mode, type, object, name] = match;
      return { mode, type, object, name };
    })
    .filter(({ name }) => name.endsWith('.tf') || name.endsWith('.tftpl') || name === '.terraform.lock.hcl');
  if (
    !entries.some(({ name }) => name.endsWith('.tf')) ||
    !entries.some(({ name }) => name === '.terraform.lock.hcl')
  ) {
    throw new Error('The pinned wallet Terraform root needs configuration and a provider lockfile.');
  }
  for (const { mode, type, name } of entries) {
    if (type !== 'blob' || !['100644', '100755'].includes(mode) || path.basename(name) !== name) {
      throw new Error('Wallet Terraform inputs must be regular files in the pinned root.');
    }
  }
  mkdirSync(destination, { mode: 0o700 });
  for (const { object, name } of entries) {
    writeFileSync(path.join(destination, name), await git(['cat-file', 'blob', object]), { mode: 0o600, flag: 'wx' });
  }
  return destination;
}
