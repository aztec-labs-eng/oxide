import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { coreAnchorSha256, parseCoreFacts } from '../core_receipt.js';
import { root } from '../lib/commands.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
// Serves s3api get-object from FAKE_CATALOG/<key>; a missing key reports NoSuchKey.
const fakeAws = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] !== 's3api' || args[1] !== 'get-object') process.exit(2);
const withValue = new Set(['--bucket', '--key', '--region', '--output']);
let key;
let outfile;
for (let i = 2; i < args.length; i++) {
  if (withValue.has(args[i])) { if (args[i] === '--key') key = args[i + 1]; i++; }
  else if (!args[i].startsWith('--')) outfile = args[i];
}
const file = path.join(process.env.FAKE_CATALOG, key);
if (!existsSync(file)) { console.error('An error occurred (NoSuchKey)'); process.exit(1); }
writeFileSync(outfile, readFileSync(file));
console.log(JSON.stringify({ ETag: '"etag"' }));
`;

const chain = JSON.parse(readFileSync(path.join(root, 'infra/root/env.json'), 'utf8')).environments.dev.chain;
const onChain = { l1ChainId: chain.chainId, l1GenesisHash: chain.genesisHash, rollupVersion: chain.rollupVersion,
  rollup: chain.rollup };
const zero64 = (digit: string) => `0x${digit.repeat(64)}`;
const portal = `0x${'2'.repeat(40)}`;
const token = zero64('3');

test('relayer_prepare derives its config from linked core, operations, and fleet receipts', t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'relayer-prepare-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const catalog = path.join(work, 'catalog');
  const bin = path.join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'aws'), fakeAws, { mode: 0o755 });
  const publish = (prefix: string, value: unknown, file?: string) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const ref = { path: `oxide-poc/dev/${prefix}/${file ? `${sha256}/${file}` : `${sha256}.json`}`, sha256 };
    mkdirSync(path.dirname(path.join(catalog, ref.path)), { recursive: true });
    writeFileSync(path.join(catalog, ref.path), bytes);
    return ref;
  };

  const seedRef = publish('deployments/seeds/brg-dev-cust-006', {});
  const facts = {
    stage: 'core', environment: 'dev', bridgeId: 'brg-dev-cust-006',
    workspace: 'dev__brg-dev-cust-006', sourceCommit: 'a'.repeat(40), seed: seedRef, ...onChain, portal, token,
    proverSubsidy: `0x${'6'.repeat(40)}`, withdrawalSubsidy: null, withdrawalPriceFeed: null,
    plainWithdrawalExecutor: `0x${'7'.repeat(40)}`, fpcFunder: `0x${'8'.repeat(40)}`,
    certManager: `0x${'a'.repeat(40)}`, nitroValidator: `0x${'b'.repeat(40)}`,
    frozenNotesRefundVerifier: `0x${'c'.repeat(40)}`, frozenDepositRefundVerifier: `0x${'d'.repeat(40)}`,
    unprocessedDepositRefundVerifier: `0x${'e'.repeat(40)}`, frozenNotesRefundVkSha256: 'c'.repeat(64),
    frozenDepositRefundVkSha256: 'd'.repeat(64), unprocessedDepositRefundVkSha256: 'e'.repeat(64),
    l2Deployment: { address: token, portal, verifiedAt: 'checkpointed', classId: zero64('9') },
    initialization: { action: 'initialized' },
    portalDeployment: { blockNumber: '1', transactionHash: zero64('b'), blockHash: zero64('c'), codeHash: zero64('d') },
    l2Artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-token/${'e'.repeat(64)}/OxideToken.json`,
      sha256: 'e'.repeat(64), classId: zero64('9') },
    claimFpc: { beneficiary: zero64('1'), classId: zero64('1'), salt: zero64('1') },
    peripheryDeployment: { withdrawalSubsidy: null,
      plainWithdrawalExecutor: { blockNumber: '1', transactionHash: zero64('b'), blockHash: zero64('c'), codeHash: zero64('7') },
      proverSubsidy: { blockNumber: '1', transactionHash: zero64('b'), blockHash: zero64('c'), codeHash: zero64('6') } },
  };
  const coreRef = publish('deployments/bridge/brg-dev-cust-006', { ...facts,
    anchorSha256: coreAnchorSha256(parseCoreFacts(facts)), previous: null, retiredExecutors: [] });
  const artifact = (kind: string, file: string) => ({
    path: `oxide-poc/dev/artifacts/host/${kind}/${'f'.repeat(64)}/${file}`, sha256: 'f'.repeat(64) });
  const hostRef = publish('deployments/host/enc-dev-cust-006-abc', {
    environment: 'dev', hostReleaseId: 'enc-dev-cust-006-abc', core: coreRef,
    sourceCommit: 'a'.repeat(40), builder: {}, dockerImageId: `sha256:${'f'.repeat(64)}`,
    eif: artifact('eif', 'oxide.eif'), hostRuntimeBundle: artifact('runtime', 'host-runtime.tar.gz'),
    proxyBundle: artifact('proxy', 'proxy.bundle'),
    measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
    bridgeContext: { PORTAL_ADDRESS: portal, L1_CHAIN_ID: String(chain.chainId), L2_TOKEN_ADDRESS: token,
      ROLLUP_VERSION: chain.rollupVersion },
  });
  const fleet = { environment: 'dev', fleetId: 'flt-dev-cust-006', core: coreRef,
    host: hostRef, readiness: { ready: true },
    outputs: { services: { router_url: 'https://router.dev.example' } } };
  const fleetRef = publish('deployments/fleet/flt-dev-cust-006', fleet);
  const operations = { stage: 'verified', environment: 'dev', operationsId: 'ops-dev-001', ...onChain,
    executor: { address: `0x${'9'.repeat(40)}` }, broadcaster: { address: zero64('2') } };
  const operationsRef = publish('deployments/operations/ops-dev-001', operations);

  const prepare = (refs: { core: unknown; operations: unknown; fleet: unknown }, extra: Record<string, string> = {}) => {
    for (const [name, ref] of Object.entries(refs)) writeFileSync(path.join(work, `${name}-ref.json`), JSON.stringify(ref));
    return spawnSync(process.execPath, [cli, 'relayer_prepare', path.join(work, 'relayer-config.json'),
      path.join(work, 'out'), path.join(work, 'core-ref.json'), path.join(work, 'operations-ref.json'),
      path.join(work, 'fleet-ref.json')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, FAKE_CATALOG: catalog,
        TARGET_ENVIRONMENT: 'dev', RELAYER_ID: 'rly-dev-cust-006', RELEASE_BUCKET: 'oxidepoc-releases-dev-test',
        AWS_REGION: 'eu-west-2', RELAYER_STATE_BUCKET: 'oxidepoc-relayer-tfstate-dev-test',
        RELEASES_KMS_KEY_ARN: 'arn:aws:kms:eu-west-2:000000000000:key/test',
        RELAYER_VPC_CIDR: '10.42.0.0/16', RELAYER_AVAILABILITY_ZONES: '["eu-west-2a","eu-west-2b"]',
        RELAYER_AMI_ID: 'ami-0abc123', RELAYER_AZTEC_API_KEY_ENABLED: 'true',
        RELAYER_DEPLOYMENT_ENV_MANIFEST_URL: '', ...extra },
    });
  };

  const prepared = prepare({ core: coreRef, operations: operationsRef, fleet: fleetRef });
  assert.equal(prepared.status, 0, prepared.stderr);
  const config = JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8'));
  assert.equal(config.portal_address, portal);
  assert.equal(config.catalog_bucket, 'oxidepoc-releases-dev-test');
  assert.deepEqual(config.receipts, { core: coreRef, operations: operationsRef, fleet: fleetRef });
  assert.deepEqual(config.availability_zones, ['eu-west-2a', 'eu-west-2b']);
  assert.equal(config.aztec_api_key_enabled, true);
  assert.equal(config.allow_unprofitable, false);
  assert.equal('alarm_topic_arn' in config, false);
  assert.equal('deployment_env_manifest_url' in config, false);

  const watching = prepare({ core: coreRef, operations: operationsRef, fleet: fleetRef },
    { RELAYER_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.dev.example/dev.v4.json' });
  assert.equal(watching.status, 0, watching.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8')).deployment_env_manifest_url,
    'https://manifest.dev.example/dev.v4.json');

  const belowCost = prepare({ core: coreRef, operations: operationsRef, fleet: fleetRef },
    { RELAYER_ALLOW_UNPROFITABLE: 'true' });
  assert.equal(belowCost.status, 0, belowCost.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8')).allow_unprofitable, true);

  // The operations pair belongs to the chain, not to a bridge; a pair on another rollup does not serve.
  const otherRollup = publish('deployments/operations/ops-dev-002', { ...operations, operationsId: 'ops-dev-002',
    rollup: `0x${'5'.repeat(40)}` });
  const otherChain = prepare({ core: coreRef, operations: otherRollup, fleet: fleetRef });
  assert.notEqual(otherChain.status, 0);
  assert.match(otherChain.stderr, /relayer operations pair is on another chain/);
  const offChainFacts = { ...facts, rollup: `0x${'5'.repeat(40)}` };
  const offChainCore = publish('deployments/bridge/brg-dev-cust-006', { ...offChainFacts,
    anchorSha256: coreAnchorSha256(parseCoreFacts(offChainFacts)), previous: null, retiredExecutors: [] });
  const offChain = prepare({ core: offChainCore, operations: operationsRef, fleet: fleetRef });
  assert.notEqual(offChain.status, 0);
  assert.match(offChain.stderr, /relayer core receipt was deployed on another chain/);

  // A fleet keeps the core revision its host was built with: another revision of the bridge serves, another bridge not.
  const anchor = coreAnchorSha256(parseCoreFacts(facts));
  const earlier = publish('deployments/bridge/brg-dev-cust-006', { ...facts, proverSubsidy: `0x${'1'.repeat(40)}`,
    anchorSha256: anchor, previous: null, retiredExecutors: [] });
  const earlierFleet = publish('deployments/fleet/flt-dev-cust-006', { ...fleet, core: earlier });
  const revised = prepare({ core: coreRef, operations: operationsRef, fleet: earlierFleet });
  assert.equal(revised.status, 0, revised.stderr);
  const otherFacts = { ...facts, certManager: `0x${'1'.repeat(40)}` };
  const otherCore = publish('deployments/bridge/brg-dev-cust-006', { ...otherFacts,
    anchorSha256: coreAnchorSha256(parseCoreFacts(otherFacts)), previous: null, retiredExecutors: [] });
  const staleFleet = publish('deployments/fleet/flt-dev-cust-006', { ...fleet, core: otherCore });
  const wrongFleet = prepare({ core: coreRef, operations: operationsRef, fleet: staleFleet });
  assert.notEqual(wrongFleet.status, 0);
  assert.match(wrongFleet.stderr, /relayer fleet serves another bridge/);
});
