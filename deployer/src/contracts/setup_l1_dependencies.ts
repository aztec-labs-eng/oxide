import path from 'node:path';

import { buildRun, noArgs, root } from '../lib/commands.js';

export function setupL1Dependencies(args: string[]): void {
  noArgs(args, 'setup_l1_dependencies');
  const l1 = path.join(root, 'l1-contracts');
  buildRun('corepack', ['yarn', 'install', '--immutable'], l1);
  buildRun('bash', ['fetch_solidity_deps.sh'], l1);
}
