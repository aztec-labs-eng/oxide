import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { root, run } from './lib/commands.mjs';

const l1 = join(root, 'l1-contracts');
run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], l1);

for (const [name, url, commit] of [
  ['nitro-validator', 'https://github.com/base/nitro-validator.git', '55860bc2f7b934fa0337ca057ac18f0a53760c21'],
  ['solidity-lib', 'https://github.com/dl-solarity/solidity-lib.git', 'b94757194de6436062c2d68118c0352be84ac4be'],
]) {
  const directory = join(l1, '.deps', name);
  if (!existsSync(join(directory, '.git'))) {
    mkdirSync(directory, { recursive: true });
    run('git', ['init', '-q'], directory);
    run('git', ['remote', 'add', 'origin', url], directory);
  }
  run('git', ['fetch', '--depth', '1', 'origin', commit], directory);
  run('git', ['checkout', '--detach', '-q', commit], directory);
}
