import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from './artifacts.js';

export function implementationDigest(): string {
  const hash = createHash('sha256');
  const visit = (relative: string): void => {
    const file = path.join(REPO_ROOT, relative);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      throw new Error(`Deployment implementation contains a symbolic link: ${relative}.`);
    }
    if (stat.isDirectory()) {
      for (const child of readdirSync(file).sort()) {
        if (
          !['.terraform', '__pycache__', '.pytest_cache'].includes(child) &&
          !child.endsWith('.tfstate') &&
          !child.endsWith('.local.md')
        ) {
          visit(path.join(relative, child));
        }
      }
    } else if (stat.isFile()) {
      hash
        .update(relative)
        .update('\0')
        .update(String(stat.mode & 0o777))
        .update('\0')
        .update(readFileSync(file))
        .update('\0');
    }
  };
  for (const root of [
    'deploy',
    'infra/version',
    'infra/environment',
    'aztec-toolchain.sh',
    'yarn-project/yarn.lock',
    ...[
      'scripts',
      'deploy-lib',
      'l1-contracts',
      'oxide-lib',
      'oxide-client',
      'noir-contracts.js',
      'resolver-lib',
    ].flatMap(pkg => [`yarn-project/${pkg}/src`, `yarn-project/${pkg}/dest`]),
  ]) {
    visit(root);
  }
  return hash.digest('hex');
}
