#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimFpcSalt, deriveClaimFpcAddress } from './dist/derive_claim_fpc_address.js';
import { deriveL2TokenSalt } from './dist/derive_l2_token_salt.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [filename, environment, outputFile, ...extra] = process.argv.slice(2);
if (!filename || !environment || !outputFile || extra.length) {
  console.error('usage: node tools/deploy/prepare_core_target.mjs TARGET_FILENAME ENVIRONMENT OUTPUT_FILE');
  process.exit(2);
}

function fail(message) {
  throw new Error(message);
}

function required(value, name, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`Invalid or missing ${name}`);
  return value;
}

const label = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;
const nonempty = /^.+$/;

try {
  if (execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }).trim()) {
    fail('Core deployment requires a clean, committed source tree');
  }
  const destination = path.resolve(outputFile);
  if (!destination.startsWith(`${root}${path.sep}`)) fail('Generated core variables must be inside the repository');
  try {
    execFileSync('git', ['check-ignore', '-q', '--', destination], { cwd: root, stdio: 'ignore' });
  } catch {
    fail('Generated core variables must be in a gitignored directory');
  }
  if (!/^[a-z][a-z0-9-]*\.json$/.test(filename)) fail('Target must be a filename in deployments/targets');
  if (environment.length < 2 || environment.length > 16 || !label.test(environment)) fail('Invalid environment');

  const targetBytes = readFileSync(path.join(root, 'deployments/targets', filename));
  const targetSha256 = createHash('sha256').update(targetBytes).digest('hex');
  const target = JSON.parse(targetBytes.toString('utf8'));
  if (target === null || typeof target !== 'object' || Array.isArray(target)) fail('Target must be a JSON object');
  const id = required(target.id, 'target id', label);
  if (target.environment !== environment) fail('Target environment does not match the selected environment');
  const bridgeId = `brg-${environment}-${id}`;
  if (bridgeId.length > 48) fail('Derived bridge_id is longer than 48 characters');
  if (filename !== `${bridgeId}.json`) fail(`Target filename must be ${bridgeId}.json`);
  if (Object.keys(target).some(key => /salt/i.test(key))) fail('Target must not contain salt fields');
  if ('fpcBeneficiary' in target) fail('fpcBeneficiary is derived and must not be in the target');
  const genesisHash = required(target.genesisHash, 'genesisHash', bytes32);
  const owner = required(process.env.CORE_PORTAL_OWNER, 'CORE_PORTAL_OWNER', address);
  const subsidyOwner = required(target.subsidyOwner, 'subsidyOwner', address);
  const claimFpcClassId = required(process.env.CORE_CLAIM_FPC_CLASS_ID, 'CORE_CLAIM_FPC_CLASS_ID', bytes32);
  const passwordHash = required(process.env.CORE_CLAIM_FPC_PASSWORD_HASH, 'CORE_CLAIM_FPC_PASSWORD_HASH', bytes32);
  const claimFpcSaltValue = claimFpcSalt(bridgeId);
  const l2TokenSalt = deriveL2TokenSalt(bridgeId);
  const fpcBeneficiary = await deriveClaimFpcAddress({
    classId: claimFpcClassId, passwordHash, salt: claimFpcSaltValue,
  });

  const fields = [
    ['bridge_id', bridgeId],
    ['chainId', target.chainId],
    ['registryAddress', required(target.registryAddress, 'registryAddress', address)],
    ['registryCodeHash', required(target.registryCodeHash, 'registryCodeHash', bytes32)],
    ['underlyingAddress', required(target.underlyingAddress, 'underlyingAddress', address)],
    ['underlyingCodeHash', required(target.underlyingCodeHash, 'underlyingCodeHash', bytes32)],
    ['owner', owner],
    ['subsidyOwner', subsidyOwner],
    ['rollupVersion', required(target.rollupVersion, 'rollupVersion', nonempty)],
    ['rollup', required(target.rollup, 'rollup', address)],
    ['inbox', required(target.inbox, 'inbox', address)],
    ['outbox', required(target.outbox, 'outbox', address)],
    ['rate', required(target.rate, 'rate', decimal)],
    ['globalLimit', required(target.globalLimit, 'globalLimit', decimal)],
    ['fpcBeneficiary', fpcBeneficiary],
    ['fpcFundingCut', required(target.fpcFundingCut, 'fpcFundingCut', decimal)],
  ];
  if (!Number.isSafeInteger(target.chainId) || target.chainId <= 0) fail('Invalid or missing chainId');
  if (typeof target.withdrawalSubsidyEnabled !== 'boolean') fail('Invalid or missing withdrawalSubsidyEnabled');
  fields.push(['withdrawalSubsidyEnabled', target.withdrawalSubsidyEnabled]);
  if (target.withdrawalSubsidyEnabled) {
    fields.push(
      ['withdrawalPriceFeedAddress', required(target.withdrawalPriceFeedAddress, 'withdrawalPriceFeedAddress', address)],
      ['withdrawalPriceFeedCodeHash', required(target.withdrawalPriceFeedCodeHash, 'withdrawalPriceFeedCodeHash', bytes32)],
    );
  } else if (target.withdrawalPriceFeedAddress !== null || target.withdrawalPriceFeedCodeHash !== null) {
    fail('Withdrawal price feed fields must be null when withdrawal subsidy is disabled');
  }

  const contents = fields.map(([name, value]) =>
    `${name} = ${JSON.stringify(value)}`).join('\n') + '\n';
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, contents, { mode: 0o600 });
  console.log(JSON.stringify({ filename, environment, bridgeId, workspace: `${environment}__${bridgeId}`,
    owner, genesisHash, rollupVersion: target.rollupVersion, targetSha256,
    varFile: destination, fpcBeneficiary,
    claimFpcClassId, claimFpcSalt: claimFpcSaltValue, l2TokenSalt }));
} catch (error) {
  console.error(`prepare_core_target: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
