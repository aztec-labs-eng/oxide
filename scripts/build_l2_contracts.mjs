import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { root, run } from './lib/commands.mjs';

const project = join(root, 'noir-projects/oxide_token_contract');
const output = join(root, 'dist/l2_contracts');
rmSync(output, { recursive: true, force: true });
mkdirSync(join(output, 'artifacts'), { recursive: true });

run('aztec', ['compile', '--inliner-aggressiveness', '0'], project);
const artifact = join(output, 'artifacts/OxideToken.json');
copyFileSync(join(project, 'target/oxide_token_contract-OxideToken.json'), artifact);
run('aztec', ['codegen', artifact, '-o', join(output, 'bindings')], output);
