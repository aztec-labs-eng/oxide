import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildRun, noArgs, requireValue, root } from '../lib/commands.js';

export function buildL1ResolverContracts(args: string[]): void {
  noArgs(args, 'build_l1_resolver_contracts');
  const l1 = path.join(root, 'l1-contracts');
  for (const dependency of [
    'node_modules/@aztec-foundation/l1-artifacts/package.json',
    'node_modules/@openzeppelin/contracts/package.json',
  ])
    requireValue(existsSync(path.join(l1, dependency)), `Missing ${dependency}; run setup_l1_dependencies first`);

  for (const pin of [
    'noir-projects/resolver_circuit/pinned/resolver_circuit.json',
    'noir-projects/resolver_circuit/pinned/vk',
    'l1-contracts/src/pinned/PinnedResolverVerifier.sol',
  ])
    requireValue(existsSync(path.join(root, pin)), `Missing resolver pin ${pin}`);

  const artifacts = path.join(root, 'dist/l1_resolver/artifacts');
  rmSync(artifacts, { recursive: true, force: true });
  buildRun(
    'aztec-forge',
    [
      'build',
      '--force',
      '--sizes',
      '--out',
      artifacts,
      'src/pinned/PinnedResolverVerifier.sol',
      'src/periphery/Resolver.sol',
    ],
    l1,
  );
}
