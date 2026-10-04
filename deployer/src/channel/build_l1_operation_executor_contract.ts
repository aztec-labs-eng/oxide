import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildRun, noArgs, requireValue, root } from '../lib/commands.js';

export function buildL1OperationExecutorContract(args: string[]): void {
  noArgs(args, 'build_l1_operation_executor_contract');
  const l1 = path.join(root, 'l1-contracts');
  requireValue(
    existsSync(path.join(l1, 'node_modules/@openzeppelin/contracts/package.json')),
    'Missing @openzeppelin/contracts; run setup_l1_dependencies first',
  );

  const artifacts = path.join(root, 'dist/l1_operation_executor/artifacts');
  rmSync(artifacts, { recursive: true, force: true });
  buildRun(
    'aztec-forge',
    ['build', '--force', '--sizes', '--out', artifacts, 'src/periphery/OperationExecutor.sol'],
    l1,
  );
}
