import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { path, root, run, requireVersion, requireFile, checkEqual, sourceFiles, prepare, manifest, fail } from './lib/build.mjs';

const updateCheckedIn = process.argv.slice(2).join(' ') === '--update-checked-in';
if (process.argv.length > 2 && !updateCheckedIn) fail('Usage: node scripts/build_refund_verifiers.mjs [--update-checked-in]');

const nargo = requireVersion('aztec-nargo', ['--version'], '1.0.0-beta.25');
const bb = requireVersion('aztec-bb', ['--version'], '5.2.0');
const node = requireVersion('node', ['--version'], 'v24.');
const names = [
  ['frozen_notes_refund', 'FrozenNotesRefundVerifier'],
  ['frozen_deposit_refund', 'FrozenDepositRefundVerifier'],
  ['unprocessed_deposit_refund', 'UnprocessedDepositRefundVerifier'],
];
const output = path('dist/refund_verifiers');
prepare(output);
const contracts = {};
for (const [name, solidityName] of names) {
  const project = path('noir-projects', name);
  run('aztec-nargo', ['compile'], project);
  const circuit = requireFile(resolve(project, 'target', `${name}.json`));
  const targetCircuit = resolve(output, 'circuits', `${name}.json`);
  const keyDirectory = resolve(output, 'keys', name);
  const key = resolve(keyDirectory, 'vk');
  const solidity = resolve(output, 'solidity', `${solidityName}.sol`);
  mkdirSync(resolve(output, 'circuits'), { recursive: true });
  mkdirSync(resolve(output, 'keys'), { recursive: true });
  mkdirSync(resolve(output, 'solidity'), { recursive: true });
  copyFileSync(circuit, targetCircuit);
  run('aztec-bb', ['write_vk', '-b', targetCircuit, '-o', keyDirectory, '-t', 'evm-no-zk']);
  run('aztec-bb', ['write_solidity_verifier', '-k', key, '-o', solidity, '-t', 'evm-no-zk']);
  if (!updateCheckedIn) checkEqual(solidity, path('l1-contracts/src/generated', `${solidityName}.sol`), solidityName);
  contracts[solidityName] = {
    circuit: `circuits/${name}.json`, key: `keys/${name}/vk`, solidity: `solidity/${solidityName}.sol`,
  };
}
if (updateCheckedIn) {
  for (const [, solidityName] of names) {
    copyFileSync(resolve(output, 'solidity', `${solidityName}.sol`), path('l1-contracts/src/generated', `${solidityName}.sol`));
  }
}
const inputs = sourceFiles([
  'noir-projects/oxide_lib', 'noir-projects/oxide_token_lib', 'noir-projects/refund_lib',
  ...names.map(([name]) => `noir-projects/${name}`),
  'l1-contracts/src/generated',
]).concat([path('scripts/build_refund_verifiers.mjs'), path('scripts/lib/build.mjs')]);
manifest('refund_verifiers', {
  tools: { nargo, bb, node }, verifierTarget: 'evm-no-zk', contracts,
  productionReady: false,
  diagnostics: ['Noir 1.0.0-beta.25 reports an insufficiently constrained Brillig call in noir-lang/sha256 v0.3.0 during a clean refund circuit compile.'],
}, inputs);
console.log('Built dist/refund_verifiers');
