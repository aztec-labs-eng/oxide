import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildRun, noArgs, requireValue, root } from '../lib/commands.js';

export function buildL1StealthDepositContracts(args: string[]): void {
  noArgs(args, 'build_l1_stealth_deposit_contracts');
  const l1 = path.join(root, 'l1-contracts');
  requireValue(
    existsSync(path.join(l1, 'node_modules/@aztec-foundation/l1-artifacts/package.json')),
    'Missing @aztec-foundation/l1-artifacts; run setup_l1_dependencies first',
  );
  requireValue(
    existsSync(path.join(l1, 'node_modules/@openzeppelin/contracts/package.json')),
    'Missing @openzeppelin/contracts; run setup_l1_dependencies first',
  );

  const artifacts = path.join(root, 'dist/l1_stealth_deposit/artifacts');
  rmSync(artifacts, { recursive: true, force: true });
  buildRun(
    'aztec-forge',
    [
      'build',
      '--force',
      '--sizes',
      '--out',
      artifacts,
      'src/periphery/DepositSIPAFactory.sol',
      'src/periphery/ForwardingTable.sol',
      'src/periphery/DepositSIPA.sol',
      'src/periphery/DepositSubsidy.sol',
    ],
    l1,
  );
}
