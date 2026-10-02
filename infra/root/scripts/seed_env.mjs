#!/usr/bin/env node
// Seed the deployment inputs listed in env.json into SSM. Keys and accounts are generated, inputs come
// from the process environment or their catalog value, and only public addresses are printed.
// Existing parameters are kept unless their entry is rotated.
//   node infra/root/scripts/seed_env.mjs ENVIRONMENT                   environment-wide entries
//   node infra/root/scripts/seed_env.mjs ENVIRONMENT --stack STACK_ID [--kind KIND]
//   ... --rotate NAME                                          replace an entry at that level
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSchnorrAccountContractAddress, getSchnorrInitializerlessAccountContractAddress } from '@aztec/accounts/schnorr';
import { Fr } from '@aztec/aztec.js/fields';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import { sha512ToGrumpkinScalar } from '@aztec/foundation/crypto/sha512';
import { deriveMasterMessageSigningSecretKey } from '@aztec/stdlib/keys';
import {
  aws, catalog, checkAccount, checkStackId, defaultsOf, entryFor, environmentFacts, environmentPrefix, parameterPath,
  parametersOf, stackKind,
} from './deploy_env.mjs';

const usage = 'usage: node infra/root/scripts/seed_env.mjs ENVIRONMENT [--stack STACK_ID [--kind fleet|name-stack|relayer]] [--rotate NAME]...';
const args = process.argv.slice(2);
const environment = args.shift();
let stack;
let stackKindArg;
const rotated = new Set();
while (args.length) {
  const [flag, value] = args.splice(0, 2);
  if (flag === '--stack' && value && !stack) stack = checkStackId(value);
  else if (flag === '--kind' && value && !stackKindArg) stackKindArg = value;
  else if (flag === '--rotate' && value) rotated.add(entryFor(value));
  else throw new Error(usage);
}
if (!environment || environment.startsWith('--')) throw new Error(usage);
if (stackKindArg && !stack) throw new Error('--kind requires --stack');
process.env.AWS_PROFILE ||= environmentFacts(environment).profile;
const kind = stack && stackKind(stack, stackKindArg);
checkAccount(environment);

// A stack seeds only its own kind of entry. The environment creates its shared entries and can rotate
// any entry, including a shared copy of a per-stack identity.
const selected = catalog.entries.filter(entry => {
  if (entry.kind === 'root-output') return false;
  if (stack) return entry.stack === kind;
  return rotated.has(entry) || !entry.stack;
});
const label = entry => parametersOf(entry).join(', ');
for (const entry of rotated) {
  if (!selected.includes(entry)) throw new Error(`${label(entry)} cannot be rotated ${stack ? `for ${stack}` : 'here'}`);
}

const existing = new Map(aws(environment, [
  'ssm', 'describe-parameters', '--parameter-filters',
  `Key=Name,Option=BeginsWith,Values=${environmentPrefix(environment)}/`,
]).Parameters.map(parameter => [parameter.Name, parameter]));
const pathsOf = entry => parametersOf(entry).map(name => parameterPath(environment, stack, name));
const typeOf = entry => entry.secret ? 'SecureString' : 'String';

// Validate the whole batch before generating or writing anything.
for (const entry of selected) {
  const found = pathsOf(entry).map(path => existing.get(path));
  if (found.some(Boolean) && !found.every(Boolean)) throw new Error(`${label(entry)} is partially present; repair it first`);
  const wrong = found.find(parameter => parameter && parameter.Type !== typeOf(entry));
  if (wrong) throw new Error(`${wrong.Name} is a ${wrong.Type}, expected ${typeOf(entry)}`);
}

const temporary = mkdtempSync(join(tmpdir(), 'oxide-deploy-seed-'));
function put(entry, name, value, overwrite) {
  const input = join(temporary, 'put-parameter.json');
  writeFileSync(input, JSON.stringify({
    Name: parameterPath(environment, stack, name), Type: typeOf(entry), Value: value,
    Description: 'Oxide deployment input', Overwrite: overwrite,
  }), { mode: 0o600 });
  try {
    aws(environment, ['ssm', 'put-parameter', '--cli-input-json', `file://${input}`]);
  } finally {
    rmSync(input, { force: true });
  }
}

const schnorrSigningKey = secret => sha512ToGrumpkinScalar([secret,
  sha256(Buffer.from('schnorr_signing_key')).readUInt32BE(0)]);

// Returns [values in parameter order, public note] or undefined when an input has no value.
async function generate(entry) {
  switch (entry.kind) {
    case 'input': {
      const value = process.env[entry.parameter] || entry.value || entry.placeholder;
      return value && [[value], value === entry.placeholder ? 'placeholder' : ''];
    }
    case 'ethereum-key': {
      const wallet = JSON.parse(execFileSync('cast', ['wallet', 'new', '--json'], { encoding: 'utf8' }))[0];
      return [[wallet.private_key], `address ${wallet.address}`];
    }
    case 'ethereum-keystore': {
      const password = randomBytes(32).toString('base64url');
      const wallet = JSON.parse(execFileSync('cast', ['wallet', 'new', '--json', temporary, 'keystore'],
        { encoding: 'utf8', env: { ...process.env, CAST_PASSWORD: password } }))[0];
      return [[readFileSync(wallet.path, 'utf8'), password], `address ${wallet.address}`];
    }
    case 'aztec-key': {
      const secret = Fr.random();
      const address = await getSchnorrInitializerlessAccountContractAddress(
        deriveMasterMessageSigningSecretKey(secret), Fr.ZERO, secret);
      return [[secret.toString()], `address ${address}`];
    }
    case 'aztec-field':
      return [[Fr.random().toString()], ''];
    case 'aztec-initializerless-account': {
      const [secret, salt] = [Fr.random(), Fr.random()];
      const address = await getSchnorrInitializerlessAccountContractAddress(
        deriveMasterMessageSigningSecretKey(secret), salt, secret);
      return [[secret.toString(), salt.toString()], `address ${address}`];
    }
    case 'aztec-schnorr-account': {
      const [secret, salt] = [Fr.random(), Fr.random()];
      const address = await getSchnorrAccountContractAddress(schnorrSigningKey(secret), salt, secret);
      return [[secret.toString(), salt.toString()], `address ${address} (deploy and fund it before use)`];
    }
    case 'db-credential':
      return [[JSON.stringify({ username: entry.username, password: randomBytes(32).toString('base64url') })], ''];
    default:
      throw new Error(`Unsupported generator for ${label(entry)}: ${entry.kind}`);
  }
}

const missing = [];
try {
  for (const entry of selected) {
    const rotate = rotated.has(entry);
    const paths = pathsOf(entry);
    if (existing.has(paths[0]) && !rotate) {
      console.log(`skip ${label(entry)} (already present)`);
      continue;
    }
    // An entry with a default is only stored when it needs its own value.
    if (entry.default !== undefined && !rotate && !parametersOf(entry).some(name => process.env[name])) {
      console.log(`skip ${label(entry)} (uses ${defaultsOf(entry).join(', ')})`);
      continue;
    }
    const generated = await generate(entry);
    if (!generated) {
      if (!entry.optional) missing.push(label(entry));
      continue;
    }
    const [values, note] = generated;
    parametersOf(entry).forEach((name, index) => put(entry, name, values[index], rotate));
    console.log(`${rotate ? 'rotate' : 'create'} ${paths.join(', ')}${note ? `; ${note}` : ''}`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
if (missing.length) {
  console.error(`No value for: ${missing.join('; ')}. Set them in the process environment and rerun.`);
  process.exitCode = 1;
}
