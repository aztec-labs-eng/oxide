import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { buildRun, noArgs, root } from './lib/commands.js';

export function setupL1Dependencies(args: string[]): void {
  noArgs(args, 'setup_l1_dependencies');
  const l1 = path.join(root, 'l1-contracts');
  buildRun('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], l1);
  for (const [name, url, commit] of [
    ['nitro-validator', 'https://github.com/base/nitro-validator.git', '55860bc2f7b934fa0337ca057ac18f0a53760c21'],
    ['solidity-lib', 'https://github.com/dl-solarity/solidity-lib.git', 'b94757194de6436062c2d68118c0352be84ac4be'],
  ] as const) {
    const directory = path.join(l1, '.deps', name);
    if (!existsSync(path.join(directory, '.git'))) {
      mkdirSync(directory, { recursive: true });
      buildRun('git', ['init', '-q'], directory);
      buildRun('git', ['remote', 'add', 'origin', url], directory);
    }
    buildRun('git', ['fetch', '--depth', '1', 'origin', commit], directory);
    buildRun('git', ['checkout', '--detach', '-q', commit], directory);
  }
}
