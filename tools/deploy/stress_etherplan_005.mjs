import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256 } from 'viem';

const root = process.cwd();
const evidence = join(root, '.context/etherplan-live-005');
mkdirSync(evidence, { recursive: true });
const signer = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const key = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const rpc = 'http://127.0.0.1:8545';
const bin = join(root, 'node_modules/etherplan/dist/cli.js');
const env = { ...process.env, ETH_RPC_URL: rpc, ETHERPLAN_DEPLOYERS: signer, ETHERPLAN_OWNER: signer, ETHERPLAN_MAX_SPEND_WEI: '10000000000000000000', DEPLOYER_PRIVATE_KEY: key, OWNER_PRIVATE_KEY: key };
const results = [];
function run(label, exe, args, cwd = root, ok = true) {
  const r = spawnSync(exe, args, { cwd, env, encoding: 'utf8', timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
  writeFileSync(join(evidence, `${label}.out`), r.stdout || '');
  writeFileSync(join(evidence, `${label}.err`), r.stderr || '');
  if (r.error || (ok && r.status !== 0) || (!ok && r.status === 0)) throw Error(`${label}: status=${r.status} error=${r.error || ''} ${(r.stderr || r.stdout || '').slice(-1200)}`);
  return r;
}
function project(release) { return join(root, 'etherplan', release); }
function args(vars = []) { return vars.flatMap(([name, value]) => ['--var', `${name}=${value}`]); }
function helper(label, phase, release, workspace = 'local', vars = [], more = []) {
  return run(label, 'corepack', ['yarn', 'deploy', 'run_etherplan', phase, `etherplan/${release}`, workspace, ...args(vars), ...more]);
}
function cli(label, command, release, vars = [], more = [], workspace = 'local', ok = true) {
  return run(label, process.execPath, [bin, command, '--workspace', workspace, ...args(vars), ...more], project(release), ok);
}
function output(release, id, workspace = 'local') {
  const label = `${release}-${workspace}-${id}-output`;
  return JSON.parse(cli(label, 'output', release, [], ['--id', `contract:${id}`], workspace).stdout).addresses[`contract:${id}`];
}
async function codeHash(address) {
  const data = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [address, 'latest'] }) }).then(r => r.json());
  if (!data.result || data.result === '0x') throw Error(`no code at ${address}: ${JSON.stringify(data)}`);
  return keccak256(data.result);
}
function baseline(release, vars = []) {
  cli(`${release}-validate`, 'validate', release, vars);
  cli(`${release}-compile`, 'compile', release, vars);
  helper(`${release}-plan`, 'plan', release, 'local', vars);
  const first = JSON.parse(readFileSync(join(project(release), '.etherplan/local/plan.json')));
  if (first.resources.some(r => r.action === 'conflict')) throw Error(`${release} baseline conflict`);
  helper(`${release}-apply`, 'apply', release, 'local', vars);
  helper(`${release}-verify`, 'verify', release, 'local', vars);
  const repeatLabel = `${release}-repeat`;
  cli(repeatLabel, 'plan', release, vars, ['--deployers', signer, '--owner', signer, '--max-spend-wei', env.ETHERPLAN_MAX_SPEND_WEI, '--out', join(evidence, `${repeatLabel}.json`)]);
  const repeat = JSON.parse(readFileSync(join(evidence, `${repeatLabel}.json`)));
  const nonReuse = repeat.resources.filter(r => r.action !== 'reuse');
  if (nonReuse.length) throw Error(`${release} repeat: ${JSON.stringify(nonReuse.map(r => [r.id, r.action]))}`);
  const row = { scenario: `${release} baseline`, first: first.resources.filter(r => r.action !== 'reuse').map(r => [r.id, r.action]), repeat: 'all reuse', verify: 'pass' };
  results.push(row); console.log(JSON.stringify(row));
}
try {
  baseline('bridge');
  const portal = output('bridge', 'oxidePortal');
  const portalCodeHash = await codeHash(portal);
  run('portal-initialize', 'cast', ['send', portal, 'initialize(bytes32)', `0x${'00'.repeat(30)}1234`, '--private-key', key, '--rpc-url', rpc, '--json']);
  baseline('l1-operations');
  baseline('stealth-deposit', [['portalAddress', portal], ['portalCodeHash', portalCodeHash]]);
  const sipaFactory = output('stealth-deposit', 'sipaFactory');
  const sipaFactoryCodeHash = await codeHash(sipaFactory);
  baseline('name-registration', [['portalAddress', portal], ['portalCodeHash', portalCodeHash], ['sipaFactoryAddress', sipaFactory], ['sipaFactoryCodeHash', sipaFactoryCodeHash]]);
  const nameRegistry = output('name-registration', 'nameRegistry');
  const nameRegistryCodeHash = await codeHash(nameRegistry);
  const accountMetadataRegistry = output('name-registration', 'accountMetadataRegistry');
  const registrationController = output('name-registration', 'registrationController');
  baseline('resolver', [['nameRegistryAddress', nameRegistry], ['nameRegistryCodeHash', nameRegistryCodeHash], ['accountMetadataRegistryAddress', accountMetadataRegistry], ['registrationControllerAddress', registrationController], ['sipaFactoryAddress', sipaFactory], ['sipaFactoryCodeHash', sipaFactoryCodeHash]]);
  writeFileSync(join(evidence, 'live-inputs.json'), JSON.stringify({ portal, portalCodeHash, sipaFactory, sipaFactoryCodeHash, nameRegistry, nameRegistryCodeHash, accountMetadataRegistry, registrationController }, null, 2));

  const operations = project('l1-operations');
  const canary = join(operations, 'canary.ethp');
  const varsFile = join(evidence, 'stress.ethpvars');
  writeFileSync(varsFile, 'chainId = 31337\nmixer = "ops-stress-001"\n');
  writeFileSync(canary, 'resource "contract" "operationExecutorCanary" {\n  artifact = "../../dist/l1_operation_executor/artifacts/OperationExecutor.sol/OperationExecutor.json"\n  source = "src/periphery/OperationExecutor.sol"\n  name = "OperationExecutor"\n  salt = derive("canary")\n  args = []\n}\n');
  try {
    helper('stress-plan', 'plan', 'l1-operations', 'stress', [], ['--var-file', '.context/etherplan-live-005/stress.ethpvars']);
    const p = JSON.parse(readFileSync(join(operations, '.etherplan/stress/plan.json')));
    const actions = p.resources.filter(r => r.action !== 'reuse').map(r => [r.id, r.action]);
    if (actions.length !== 2 || actions.some(([, action]) => action !== 'deploy')) throw Error(`stress plan: ${JSON.stringify(actions)}`);
    helper('stress-apply', 'apply', 'l1-operations', 'stress', [], ['--var-file', '.context/etherplan-live-005/stress.ethpvars']);
    helper('stress-verify', 'verify', 'l1-operations', 'stress', [], ['--var-file', '.context/etherplan-live-005/stress.ethpvars']);
    helper('stress-repeat', 'plan', 'l1-operations', 'stress', [], ['--var-file', '.context/etherplan-live-005/stress.ethpvars']);
    const repeat = JSON.parse(readFileSync(join(operations, '.etherplan/stress/plan.json')));
    if (repeat.resources.some(r => r.action !== 'reuse')) throw Error('stress workspace repeat was not all reuse');
    const local = output('l1-operations', 'operationExecutor');
    const stress = output('l1-operations', 'operationExecutor', 'stress');
    const canaryAddress = output('l1-operations', 'operationExecutorCanary', 'stress');
    if (local === stress || stress === canaryAddress) throw Error('workspace addresses collided');
    results.push({ scenario: 'split canary and two workspaces', actions, local, stress, canaryAddress, verify: 'pass', repeat: 'all reuse' });
    console.log(JSON.stringify(results.at(-1)));
  } finally { rmSync(canary, { force: true }); }

  const duplicate = join(project('bridge'), 'duplicate.stress.ethp');
  writeFileSync(duplicate, 'resource "contract" "certManager" {\n  artifact = "../../dist/l1_contracts/artifacts/CertManager.sol/CertManager.json"\n  source = "src/core/lib/CertManager.sol"\n  name = "CertManager"\n  salt = derive\n  args = []\n}\n');
  try {
    const r = cli('duplicate-declaration', 'validate', 'bridge', [], [], 'local', false);
    if (!/duplicate/i.test(r.stderr + r.stdout) || !/main\.ethp/.test(r.stderr + r.stdout) || !/duplicate\.stress\.ethp/.test(r.stderr + r.stdout)) throw Error('duplicate did not identify both files');
    results.push({ scenario: 'duplicate declaration across files', expectedError: 'duplicate with both source files' });
  } finally { rmSync(duplicate, { force: true }); }
  const broken = join(project('bridge'), 'broken.stress.ethp');
  writeFileSync(broken, 'resource "check" "broken" {\n  target = contracts.doesNotExist\n  getter = "owner"\n  equals = var.owner\n}\n');
  try {
    const r = cli('unknown-cross-file-ref', 'validate', 'bridge', [], [], 'local', false);
    if (!/broken\.stress\.ethp/.test(r.stderr + r.stdout) || !/doesNotExist/.test(r.stderr + r.stdout)) throw Error('missing cross-file reference diagnostic');
    results.push({ scenario: 'unknown cross-file reference', expectedError: 'source location and missing reference' });
  } finally { rmSync(broken, { force: true }); }
  const missing = join(evidence, 'missing-project'); mkdirSync(missing, { recursive: true });
  const missingResult = run('missing-main', bin, ['validate'], missing, false);
  if (!/main\.ethp/.test(missingResult.stderr + missingResult.stdout)) throw Error('missing main error absent');
  results.push({ scenario: 'missing main', expectedError: 'main.ethp required' });

  const wrong = cli('wrong-chain', 'plan', 'bridge', [['chainId', '1']], ['--deployers', signer, '--owner', signer, '--max-spend-wei', env.ETHERPLAN_MAX_SPEND_WEI, '--out', join(evidence, 'wrong-chain.json')], 'local', false);
  if (!/Connected to chain 31337; spec requires 1/.test(wrong.stderr + wrong.stdout)) throw Error('wrong-chain error absent');
  results.push({ scenario: 'wrong chain', expectedError: 'chain 31337 vs 1' });

  const wrongHashPath = join(evidence, 'wrong-code-hash.json');
  cli('wrong-code-hash', 'plan', 'bridge', [['underlyingCodeHash', `0x${'00'.repeat(32)}`]], ['--deployers', signer, '--owner', signer, '--max-spend-wei', env.ETHERPLAN_MAX_SPEND_WEI, '--out', wrongHashPath], 'local', false);
  const wrongHash = JSON.parse(readFileSync(wrongHashPath));
  const conflicts = wrongHash.resources.filter(r => r.action === 'conflict').map(r => r.id);
  if (!conflicts.includes('external:underlying')) throw Error(`wrong hash did not conflict: ${JSON.stringify(conflicts)}`);
  results.push({ scenario: 'wrong live external code hash', expectedResult: 'conflict', conflicts });

  const removedOption = run('removed-spec-option', bin, ['validate', '--spec', 'main.ethp', '--workspace', 'local'], project('bridge'), false);
  if (!/--spec/.test(removedOption.stderr + removedOption.stdout)) throw Error('removed --spec option was accepted');
  results.push({ scenario: 'removed --spec option', expectedError: 'unknown --spec' });

  helper('stale-plan', 'plan', 'bridge');
  const subsidiesFile = join(project('bridge'), 'subsidies.ethp');
  const original = readFileSync(subsidiesFile, 'utf8');
  if (!original.includes('PORTAL = contracts.oxidePortal.address')) throw Error('subsidy PORTAL check not found');
  writeFileSync(subsidiesFile, original.replace('PORTAL = contracts.oxidePortal.address', 'PORTAL = "0x0000000000000000000000000000000000000000"'));
  try {
    const stale = run('stale-split-apply', 'corepack', ['yarn', 'deploy', 'run_etherplan', 'apply', 'etherplan/bridge', 'local'], root, false);
    if (!/stale-spec/i.test(stale.stderr + stale.stdout)) throw Error('split-file stale-spec error absent');
    results.push({ scenario: 'edited split file after plan', expectedError: 'stale-spec before signing' });
  } finally { writeFileSync(subsidiesFile, original); }
  helper('bridge-post-stale-verify', 'verify', 'bridge');
  writeFileSync(join(evidence, 'results.json'), JSON.stringify(results, null, 2));
} catch (error) {
  writeFileSync(join(evidence, 'partial-results.json'), JSON.stringify(results, null, 2));
  throw error;
}
