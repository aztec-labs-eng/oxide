#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fr } from '@aztec/aztec.js/fields';
import { getSchnorrInitializerlessAccountContractAddress } from '@aztec/accounts/schnorr';
import { deriveMasterMessageSigningSecretKey } from '@aztec/stdlib/keys';

const manifest = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'env.json'), 'utf8'));
const profile = process.env.AWS_PROFILE || 'zkmoney-dev';
const rotateIds = new Set();
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  if (args[i] !== '--rotate' || !args[i + 1]) {
    throw new Error('Usage: node infra/root/seed_env.mjs [--rotate ENTRY_ID]...');
  }
  rotateIds.add(args[i + 1]);
}
const entries = new Map(manifest.entries.map(entry => [entry.id, entry]));
for (const id of rotateIds) {
  if (!entries.has(id)) throw new Error(`Unknown entry: ${id}`);
}
if (!/^\/[a-z0-9/-]+$/.test(manifest.prefix) || !/^\d{12}$/.test(manifest.accountId)) {
  throw new Error('Invalid env.json account or prefix');
}

function aws(args) {
  return JSON.parse(execFileSync('aws', [
    ...args, '--profile', profile, '--region', manifest.region, '--output', 'json', '--no-cli-pager',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

const identity = aws(['sts', 'get-caller-identity']);
if (identity.Account !== manifest.accountId) {
  throw new Error(`AWS profile ${profile} points to account ${identity.Account}, expected ${manifest.accountId}`);
}

const names = entry => entry.parameters ?? [entry.parameter];
const pathFor = parameter => `${manifest.prefix}/${parameter}`;
const existing = new Map(aws([
  'ssm', 'describe-parameters', '--parameter-filters',
  `Key=Name,Option=BeginsWith,Values=${manifest.prefix}/`,
]).Parameters.map(parameter => [parameter.Name, parameter]));

// Validate the full batch before generating or writing any secret.
for (const entry of entries.values()) {
  const found = names(entry).map(parameter => existing.get(pathFor(parameter)));
  if (found.some(Boolean) && !found.every(Boolean)) {
    throw new Error(`${entry.id} is partially present in SSM; repair the pair before seeding`);
  }
  if (found.some(parameter => parameter && parameter.Type !== 'SecureString')) {
    throw new Error(`${entry.id} has a parameter that is not SecureString`);
  }
  if (rotateIds.has(entry.id) && entry.kind === 'url' && !process.env[entry.parameter]) {
    throw new Error(`Set ${entry.parameter} in the process environment before rotating ${entry.id}`);
  }
}

const temporary = mkdtempSync(join(tmpdir(), 'oxide-deploy-seed-'));
function put(name, value, overwrite) {
  const inputFile = join(temporary, 'put-parameter.json');
  writeFileSync(inputFile, JSON.stringify({
    Name: pathFor(name), Type: 'SecureString', Value: value,
    Description: 'Oxide dev deployment input', Overwrite: overwrite,
  }), { mode: 0o600 });
  try {
    aws(['ssm', 'put-parameter', '--cli-input-json', `file://${inputFile}`]);
  } finally {
    rmSync(inputFile, { force: true });
  }
}

try {
  for (const entry of entries.values()) {
    const rotate = rotateIds.has(entry.id);
    const present = existing.has(pathFor(names(entry)[0]));
    if (present && !rotate) {
      console.log(`skip ${entry.id} (already present)`);
      continue;
    }

    if (entry.kind === 'url' || entry.kind === 'literal') {
      const value = process.env[entry.parameter] || entry.value || entry.placeholder;
      if (!value) throw new Error(`No value configured for ${entry.id}`);
      put(entry.parameter, value, rotate);
      console.log(`${rotate ? 'rotate' : 'create'} ${pathFor(entry.parameter)}${value === entry.placeholder ? ' (placeholder)' : ''}`);
    } else if (entry.kind === 'ethereum-key') {
      const wallet = JSON.parse(execFileSync('cast', ['wallet', 'new', '--json'], { encoding: 'utf8' }))[0];
      put(entry.parameter, wallet.private_key, rotate);
      console.log(`${rotate ? 'rotate' : 'create'} ${pathFor(entry.parameter)}; address ${wallet.address}`);
    } else if (entry.kind === 'aztec-key' || entry.kind === 'aztec-field') {
      const secret = Fr.random();
      put(entry.parameter, secret.toString(), rotate);
      if (entry.kind === 'aztec-key') {
        const signingKey = deriveMasterMessageSigningSecretKey(secret);
        const address = await getSchnorrInitializerlessAccountContractAddress(signingKey, Fr.ZERO, secret);
        console.log(`${rotate ? 'rotate' : 'create'} ${pathFor(entry.parameter)}; address ${address}`);
      } else {
        console.log(`${rotate ? 'rotate' : 'create'} ${pathFor(entry.parameter)}`);
      }
    } else if (entry.kind === 'ethereum-keystore') {
      const password = randomBytes(32).toString('base64url');
      const wallet = JSON.parse(execFileSync('cast', [
        'wallet', 'new', '--json', temporary, 'portal-owner',
      ], { encoding: 'utf8', env: { ...process.env, CAST_PASSWORD: password } }))[0];
      const keystore = readFileSync(wallet.path, 'utf8');
      put(entry.parameters[0], keystore, rotate);
      put(entry.parameters[1], password, rotate);
      console.log(`${rotate ? 'rotate' : 'create'} ${entry.parameters.map(pathFor).join(', ')}; address ${wallet.address}`);
    } else {
      throw new Error(`Unsupported generator for ${entry.id}: ${entry.kind}`);
    }
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
