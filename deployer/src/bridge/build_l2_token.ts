import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildRun, noArgs, root } from '../lib/commands.js';

export function buildL2Token(args: string[]): void {
  noArgs(args, 'build_l2_token');
  const project = path.join(root, 'noir-projects/oxide_token_contract');
  const output = path.join(root, 'dist/l2_token');
  rmSync(path.join(root, 'dist/l2_contracts'), { recursive: true, force: true });
  rmSync(output, { recursive: true, force: true });
  mkdirSync(path.join(output, 'artifacts'), { recursive: true });
  const compiledArtifact = path.join(project, 'target/oxide_token_contract-OxideToken.json');
  if (process.env.NOIR_BUILD_CACHE_HIT !== 'true' || !existsSync(compiledArtifact))
    buildRun('aztec', ['compile', '--inliner-aggressiveness', '0'], project);
  const artifact = path.join(output, 'artifacts/OxideToken.json');
  copyFileSync(compiledArtifact, artifact);
  buildRun('aztec', ['codegen', artifact, '-o', path.join(output, 'bindings')], output);
}
