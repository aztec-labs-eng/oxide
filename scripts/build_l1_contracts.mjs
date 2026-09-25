import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generatedConstants } from './lib/generate_constants.mjs';
import { path, root, run, capture, requireVersion, requireFile, sourceFiles, files, prepare, manifest, verifyManifest, sha, fail } from './lib/build.mjs';

const forge = requireVersion('aztec-forge', ['--version'], '1.4.1');
requireVersion('node', ['--version'], 'v24.');
const refund = verifyManifest('refund_verifiers');
for (const [logical, item] of Object.entries(refund.contracts)) {
  const generated = requireFile(path('dist/refund_verifiers', item.solidity));
  const committed = requireFile(path('l1-contracts/src/generated', `${logical}.sol`));
  if (sha(generated) !== sha(committed)) fail(`${logical} verifier differs from committed Solidity`);
}
const committedConstants = requireFile(path('l1-contracts/src/generated/OxideConstants.gen.sol'));
if (readFileSync(committedConstants, 'utf8') !== generatedConstants) fail('Solidity constants differ from Noir source');

const l1 = path('l1-contracts');
const packageLock = requireFile(resolve(l1, 'package-lock.json'));
const artifactPackage = resolve(l1, 'node_modules/@aztec/l1-artifacts/package.json');
run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], l1);
if (JSON.parse(readFileSync(artifactPackage, 'utf8')).version !== '5.2.0') fail('Expected @aztec/l1-artifacts 5.2.0');

function ensureGitDependency(name, url, commit) {
  const destination = resolve(l1, '.deps', name);
  if (!existsSync(resolve(destination, '.git'))) {
    mkdirSync(destination, { recursive: true });
    run('git', ['init', '-q'], destination);
    run('git', ['remote', 'add', 'origin', url], destination);
  }
  let current = '';
  try { current = capture('git', ['rev-parse', 'HEAD'], destination); } catch { /* empty checkout */ }
  if (current !== commit) {
    run('git', ['fetch', '--depth', '1', 'origin', commit], destination);
    run('git', ['checkout', '--detach', '-q', commit], destination);
  }
  if (capture('git', ['rev-parse', 'HEAD'], destination) !== commit) fail(`${name} revision mismatch`);
  if (capture('git', ['status', '--porcelain'], destination)) fail(`${name} checkout is modified`);
}
ensureGitDependency('nitro-validator', 'https://github.com/base/nitro-validator.git', '55860bc2f7b934fa0337ca057ac18f0a53760c21');
ensureGitDependency('solidity-lib', 'https://github.com/dl-solarity/solidity-lib.git', 'b94757194de6436062c2d68118c0352be84ac4be');

const output = path('dist/l1_contracts');
prepare(output);
mkdirSync(resolve(output, 'generated'), { recursive: true });
writeFileSync(resolve(output, 'generated/OxideConstants.gen.sol'), generatedConstants);
run('aztec-forge', ['build', '--force', '--sizes', 'src/core/OxidePortal.sol', 'src/core/TeeRegistry.sol', 'src/periphery/PlainWithdrawalExecutor.sol', 'src/generated/FrozenNotesRefundVerifier.sol', 'src/generated/FrozenDepositRefundVerifier.sol', 'src/generated/UnprocessedDepositRefundVerifier.sol'], l1);
const artifacts = files(resolve(output, 'artifacts')).filter(file => file.endsWith('.json'));
if (artifacts.length === 0) fail('Foundry produced no contract artifacts');
const contractFiles = Object.fromEntries([
  ['OxidePortal', 'OxidePortal.sol/OxidePortal.json'],
  ['TeeRegistry', 'TeeRegistry.sol/TeeRegistry.json'],
  ['PlainWithdrawalExecutor', 'PlainWithdrawalExecutor.sol/PlainWithdrawalExecutor.json'],
  ['FrozenNotesRefundVerifier', 'FrozenNotesRefundVerifier.sol/HonkVerifier.json'],
  ['FrozenDepositRefundVerifier', 'FrozenDepositRefundVerifier.sol/HonkVerifier.json'],
  ['UnprocessedDepositRefundVerifier', 'UnprocessedDepositRefundVerifier.sol/HonkVerifier.json'],
].map(([name, file]) => [name, `artifacts/${file}`]));
const libraryFiles = Object.fromEntries([
  ['FrozenNotesRefundRelationsLib', 'FrozenNotesRefundVerifier.sol/RelationsLib.json'],
  ['FrozenDepositRefundRelationsLib', 'FrozenDepositRefundVerifier.sol/RelationsLib.json'],
  ['UnprocessedDepositRefundRelationsLib', 'UnprocessedDepositRefundVerifier.sol/RelationsLib.json'],
].map(([name, file]) => [name, `artifacts/${file}`]));
function describeArtifact(file) {
  const artifact = JSON.parse(readFileSync(requireFile(resolve(output, file)), 'utf8'));
  const initcodeBytes = (artifact.bytecode.object.length - 2) / 2;
  const runtimeBytes = (artifact.deployedBytecode.object.length - 2) / 2;
  if (initcodeBytes > 49152 || runtimeBytes > 24576) fail(`${file} exceeds EVM code size limits`);
  return { artifact: file, initcodeBytes, runtimeBytes, linkReferences: artifact.bytecode.linkReferences };
}
const contracts = Object.fromEntries(Object.entries(contractFiles).map(([name, file]) => [name, describeArtifact(file)]));
const libraries = Object.fromEntries(Object.entries(libraryFiles).map(([name, file]) => [name, describeArtifact(file)]));
const inputs = sourceFiles(['l1-contracts/src']).concat([
  path('l1-contracts/foundry.toml'), path('l1-contracts/package.json'), packageLock,
  path('noir-projects/oxide_lib/src/constants.nr'),
  path('dist/refund_verifiers/manifest.json'),
  path('scripts/build_l1_contracts.mjs'), path('scripts/lib/build.mjs'), path('scripts/lib/generate_constants.mjs'),
]);
manifest('l1_contracts', {
  tools: { forge },
  productionReady: refund.productionReady,
  diagnostics: refund.diagnostics,
  dependencies: { aztecL1Artifacts: '5.2.0', nitroValidator: '55860bc2f7b934fa0337ca057ac18f0a53760c21', solarity: 'b94757194de6436062c2d68118c0352be84ac4be' },
  contracts,
  libraries,
  artifacts: artifacts.map(file => file.slice(output.length + 1)),
}, inputs);
console.log('Built dist/l1_contracts');
