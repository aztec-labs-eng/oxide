import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { path, run, requireVersion, requireFile, sourceFiles, files, prepare, manifest, fail } from './lib/build.mjs';

const aztec = requireVersion('aztec', ['--version'], '5.2.0');
requireVersion('aztec-nargo', ['--version'], '1.0.0-beta.25');
const node = requireVersion('node', ['--version'], 'v24.');
const project = path('noir-projects/oxide_token_contract');
const output = path('dist/l2_contracts');
prepare(output);
run('aztec', ['compile', '--inliner-aggressiveness', '0'], project);
const artifact = requireFile(resolve(project, 'target', 'oxide_token_contract-OxideToken.json'));
mkdirSync(resolve(output, 'artifacts'), { recursive: true });
const destination = resolve(output, 'artifacts', 'OxideToken.json');
copyFileSync(artifact, destination);
run('aztec', ['codegen', destination, '-o', resolve(output, 'bindings')], output);
const bindings = files(resolve(output, 'bindings'));
if (bindings.length === 0) fail('Aztec codegen produced no bindings');
const inputs = sourceFiles([
  'noir-projects/oxide_lib', 'noir-projects/oxide_token_lib', 'noir-projects/oxide_token_contract',
]).concat([path('scripts/build_l2_contracts.mjs'), path('scripts/lib/build.mjs')]);
manifest('l2_contracts', { tools: { aztec, node }, contracts: { OxideToken: { artifact: 'artifacts/OxideToken.json', bindings: bindings.map(file => file.slice(output.length + 1)) } } }, inputs);
console.log('Built dist/l2_contracts');
