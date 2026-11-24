import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildRun, noArgs, requireValue, root } from '../lib/commands.js';

export function buildL1NameRegistrationContracts(args: string[]): void {
  noArgs(args, 'build_l1_name_registration_contracts');
  const l1 = path.join(root, 'l1-contracts');
  for (const dependency of [
    'node_modules/@aztec-foundation/l1-artifacts/package.json',
    'node_modules/@openzeppelin/contracts/package.json',
  ])
    requireValue(existsSync(path.join(l1, dependency)), `Missing ${dependency}; run setup_l1_dependencies first`);

  const artifacts = path.join(root, 'dist/l1_name_registration/artifacts');
  rmSync(artifacts, { recursive: true, force: true });
  buildRun(
    'aztec-forge',
    [
      'build',
      '--force',
      '--sizes',
      '--out',
      artifacts,
      'src/periphery/NameRegistry.sol',
      'src/periphery/AccountMetadataRegistry.sol',
      'src/periphery/NamePortal.sol',
      'src/periphery/OxideAccountFactory.sol',
      'src/periphery/RegistrationController.sol',
      'src/periphery/RegistrationSIPA.sol',
      'src/periphery/AddPasskeySIPA.sol',
      'src/periphery/RegistrationSIPAFactory.sol',
      'src/periphery/AddPasskeySIPAFactory.sol',
    ],
    l1,
  );
}
