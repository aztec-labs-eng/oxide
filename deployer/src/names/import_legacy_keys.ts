import { execFileSync, spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Hex, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { awsOrMissing, checkAccount, parameterPath, secretName } from '../lib/aws_param_helpers.js';
import { address, parseJson, record, requireValue, root, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { readAccountsSeed } from './accounts.js';
import { liveCall } from './common.js';

type Json = Record<string, unknown>;

// An environment that adopts an earlier pipeline's accounts contracts must sign with that pipeline's keys: the
// NameRegistry owner repoints the registry, and the resolver operator writes the entry that the earlier users'
// records name. import_legacy_keys copies those keys from the earlier pipeline's AWS account into this environment's
// keystores and settings, after it checks each key against the adopted contracts. The domain owner of the earlier
// pipeline can be a key that never leaves its signer, such as a KMS key; then the import sets only its address.

export type Role = 'NAME_OWNER' | 'DOMAIN_OWNER' | 'RESOLVER_OPERATOR';
const roles: Role[] = ['NAME_OWNER', 'DOMAIN_OWNER', 'RESOLVER_OPERATOR'];

// A version 3 Ethereum keystore, in the `{ keystore, password }` shape that the seeder writes.
export function keystoreSecret(privateKey: Hex, password = randomBytes(32).toString('base64url')): string {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const kdfparams = { dklen: 32, n: 1 << 14, r: 8, p: 1, salt: salt.toString('hex') };
  const derived = scryptSync(password, salt, 32, { N: kdfparams.n, r: kdfparams.r, p: kdfparams.p });
  const cipher = createCipheriv('aes-128-ctr', derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(privateKey.slice(2), 'hex')), cipher.final()]);
  const mac = keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])).slice(2);
  const keystore = {
    version: 3,
    id: randomUUID(),
    address: privateKeyToAccount(privateKey).address.slice(2).toLowerCase(),
    crypto: {
      cipher: 'aes-128-ctr',
      cipherparams: { iv: iv.toString('hex') },
      ciphertext: ciphertext.toString('hex'),
      kdf: 'scrypt',
      kdfparams,
      mac,
    },
  };
  return JSON.stringify({ keystore: JSON.stringify(keystore), password });
}

// The address of a seeded keystore secret, or undefined when it does not decrypt with its password.
export function keystoreAddress(secret: string): string | undefined {
  try {
    const { keystore, password } = record(parseJson(Buffer.from(secret), 'keystore secret'), 'keystore secret');
    const crypto = record(record(parseJson(Buffer.from(String(keystore)), 'keystore'), 'keystore').crypto, 'crypto');
    const kdf = record(crypto.kdfparams, 'kdfparams');
    requireValue(crypto.kdf === 'scrypt' && crypto.cipher === 'aes-128-ctr', 'unsupported keystore');
    const derived = scryptSync(String(password), Buffer.from(String(kdf.salt), 'hex'), Number(kdf.dklen), {
      N: Number(kdf.n),
      r: Number(kdf.r),
      p: Number(kdf.p),
      maxmem: 512 * 1024 * 1024,
    });
    const ciphertext = Buffer.from(String(crypto.ciphertext), 'hex');
    const mac = keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])).slice(2);
    if (mac !== crypto.mac) return undefined;
    const iv = Buffer.from(String(record(crypto.cipherparams, 'cipherparams').iv), 'hex');
    const decipher = createDecipheriv('aes-128-ctr', derived.subarray(0, 16), iv);
    const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return privateKeyToAccount(`0x${key.toString('hex')}`).address.toLowerCase();
  } catch {
    return undefined;
  }
}

// The private key in an earlier pipeline's secret: a raw key, with or without its 0x prefix.
export function rawKey(value: string, what: string): Hex {
  const match = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(value.trim());
  requireValue(match, `${what} does not hold a raw private key`);
  return `0x${match[1]!.toLowerCase()}`;
}

// What the earlier contracts expect for each role: the address that must sign as it.
export type Expected = { NAME_OWNER: string; DOMAIN_OWNER: string; isResolverOperator: (operator: string) => boolean };
// What the environment holds now: the setting value and the address of the keystore, for each role.
export type Present = Record<Role, { setting?: string; keystore?: string; keystoreUnreadable?: boolean }>;
export type Import = { role: Role; secret: string; key?: Hex; address: string };
export type Action = {
  role: Role;
  address: string;
  writeSetting: boolean;
  writeKeystore: boolean;
  replaces: string[];
  note?: string;
};

// What the import writes for each role, after it checks each key against the earlier contracts. A value that is
// already there and equal is kept; another value is replaced only with `rotate`.
export function planImport(imports: Import[], expected: Expected, present: Present, rotate: boolean): Action[] {
  const actions: Action[] = [];
  for (const role of roles) {
    const item = imports.find(candidate => candidate.role === role);
    if (role !== 'DOMAIN_OWNER' && !item) continue;
    // Without its key, the domain owner gets the address that the adopted NameRegistry names.
    const target = (item ? item.address : expected.DOMAIN_OWNER).toLowerCase();
    if (role === 'RESOLVER_OPERATOR') {
      requireValue(
        expected.isResolverOperator(target),
        `${item!.secret} gives ${target}, which has no resolver operator entry in the adopted AccountMetadataRegistry`,
      );
    } else if (item) {
      requireValue(
        target === expected[role].toLowerCase(),
        `${item.secret} gives ${item.address}, but the adopted NameRegistry expects ${expected[role]} as its ${role}`,
      );
    }
    const now = present[role];
    const writeSetting = now.setting?.toLowerCase() !== target;
    const writeKeystore = Boolean(item?.key) && now.keystore?.toLowerCase() !== target;
    const replaces = [
      ...(writeSetting && now.setting ? [`${role}=${now.setting}`] : []),
      ...(writeKeystore && (now.keystore || now.keystoreUnreadable)
        ? [`${role}_KEYSTORE (${now.keystore ?? 'unreadable'})`]
        : []),
    ];
    requireValue(
      rotate || replaces.length === 0,
      `the environment already holds ${replaces.join(' and ')}; keep a copy, then run again with --rotate`,
    );
    actions.push({
      role,
      address: target,
      writeSetting,
      writeKeystore,
      replaces,
      ...(role === 'DOMAIN_OWNER' && !item
        ? { note: 'address only: the environment holds no domain owner key, so it cannot sign name claims' }
        : {}),
    });
  }
  return actions;
}

function sourceSecret(profile: string, region: string, name: string): string {
  return execFileSync(
    'aws',
    [
      '--profile', profile, '--region', region, 'secretsmanager', 'get-secret-value', '--secret-id', name,
      '--query', 'SecretString', '--output', 'text', '--no-cli-pager',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function presentState(environment: string): Present {
  const present = {} as Present;
  for (const role of roles) {
    const setting = awsOrMissing<{ Parameter?: { Value?: string } }>(environment, [
      'ssm', 'get-parameter', '--name', parameterPath(environment, undefined, role),
    ])?.Parameter?.Value;
    const secret = awsOrMissing<{ SecretString?: string }>(environment, [
      'secretsmanager', 'get-secret-value', '--secret-id', secretName(environment, undefined, `${role}_KEYSTORE`),
    ])?.SecretString;
    const keystore = secret === undefined ? undefined : keystoreAddress(secret);
    present[role] = {
      ...(setting ? { setting } : {}),
      ...(keystore ? { keystore } : {}),
      ...(secret !== undefined && !keystore ? { keystoreUnreadable: true } : {}),
    };
  }
  return present;
}

// Runs the seeder on exactly the given values, so it creates no other input of the environment. The caller checks
// what it wrote by reading it back.
function seed(
  environment: string,
  section: '--secrets-only' | '--vars-only',
  values: Record<string, string>,
  rotate: string[],
): void {
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, 'deployer/dist/cli.js'),
      'seed_aws_params',
      environment,
      section,
      '--only',
      Object.keys(values)
        .map(name => name.replace(/_FILE$/, ''))
        .join(','),
      ...rotate.flatMap(name => ['--rotate', name]),
    ],
    { encoding: 'utf8', env: { ...process.env, ...values }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  requireValue(result.status === 0, `seed_aws_params ${section} failed`);
}

// import_legacy_keys ENVIRONMENT ACCOUNTS_ID --source-profile PROFILE [--source-region REGION]
//   [--name-owner SECRET] [--domain-owner SECRET] [--resolver-operator SECRET] [--rotate] [--write]
export function importLegacyKeys(args: string[]): void {
  const usage =
    'usage: import_legacy_keys ENVIRONMENT ACCOUNTS_ID --source-profile PROFILE [--source-region REGION] ' +
    '[--name-owner SECRET] [--domain-owner SECRET] [--resolver-operator SECRET] [--rotate] [--write]';
  const options: Record<string, string> = {};
  const positional: string[] = [];
  let rotate = false;
  let write = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--rotate') rotate = true;
    else if (arg === '--write') write = true;
    else if (arg.startsWith('--')) {
      requireValue(index + 1 < args.length, usage);
      options[arg.slice(2)] = args[++index]!;
    } else positional.push(arg);
  }
  const [environment, accountsId, ...extra] = positional;
  requireValue(environment && accountsId && extra.length === 0 && options['source-profile'], usage);
  const unknown = Object.keys(options).filter(
    name => !['source-profile', 'source-region', 'name-owner', 'domain-owner', 'resolver-operator'].includes(name),
  );
  requireValue(unknown.length === 0, usage);
  const site = deployEnvironment();
  requireValue(environment === site.name, 'environment differs from TARGET_ENVIRONMENT');
  checkAccount(environment);
  const seedFile = readAccountsSeed(environment, accountsId);
  requireValue(seedFile, `${accountsId} has no accounts seed; the import is for adopted accounts`);
  const adoption = seedFile.adoption;
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const registry = adoption.nameRegistry.address;
  const metadata = adoption.accountMetadataRegistry.address;
  const expected: Expected = {
    NAME_OWNER: stringField(liveCall(rpc, registry, 'owner()(address)'), 'NameRegistry owner', address),
    DOMAIN_OWNER: stringField(liveCall(rpc, registry, 'domainOwner()(address)'), 'NameRegistry domain owner', address),
    isResolverOperator: operator => {
      try {
        liveCall(rpc, metadata, 'getResolverOperator(address)(((uint256,uint256),bytes32,string,address))', [operator]);
        return true;
      } catch {
        return false;
      }
    },
  };
  requireValue(
    expected.DOMAIN_OWNER.toLowerCase() === adoption.domainOwner,
    `the adopted NameRegistry has domain owner ${expected.DOMAIN_OWNER}, not the ${adoption.domainOwner} of its seed`,
  );

  const profile = options['source-profile']!;
  const region = options['source-region'] ?? 'us-east-1';
  const flags: Record<Role, string> = {
    NAME_OWNER: 'name-owner',
    DOMAIN_OWNER: 'domain-owner',
    RESOLVER_OPERATOR: 'resolver-operator',
  };
  const imports: Import[] = roles
    .filter(role => options[flags[role]])
    .map(role => {
      const secret = options[flags[role]]!;
      const key = rawKey(sourceSecret(profile, region, secret), secret);
      return { role, secret, key, address: privateKeyToAccount(key).address.toLowerCase() };
    });
  const present = presentState(environment);
  const actions = planImport(imports, expected, present, rotate);

  for (const action of actions) {
    const writes = [
      ...(action.writeSetting ? [action.role] : []),
      ...(action.writeKeystore ? [`${action.role}_KEYSTORE`] : []),
    ];
    console.log(
      `${action.role}: ${action.address} — ${writes.length ? `writes ${writes.join(', ')}` : 'already in place'}` +
        (action.replaces.length ? `, replacing ${action.replaces.join(', ')}` : '') +
        (action.note ? ` (${action.note})` : ''),
    );
  }
  if (!write) {
    console.log('Nothing written; run again with --write to write these values.');
    return;
  }

  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-legacy-keys-'));
  try {
    const keystores: Record<string, string> = {};
    const settings: Record<string, string> = {};
    const rotateSecrets: string[] = [];
    const rotateSettings: string[] = [];
    const backup: Json = {};
    for (const action of actions) {
      const item = imports.find(candidate => candidate.role === action.role);
      if (action.writeKeystore && item?.key) {
        const file = path.join(temporary, `${action.role}.json`);
        writeFileSync(file, keystoreSecret(item.key), { mode: 0o600 });
        keystores[`${action.role}_KEYSTORE_FILE`] = file;
        if (present[action.role].keystore || present[action.role].keystoreUnreadable) {
          rotateSecrets.push(`${action.role}_KEYSTORE`);
          backup[`${action.role}_KEYSTORE`] = awsOrMissing<{ SecretString?: string }>(environment, [
            'secretsmanager',
            'get-secret-value',
            '--secret-id',
            secretName(environment, undefined, `${action.role}_KEYSTORE`),
          ])?.SecretString;
        }
      }
      if (action.writeSetting) {
        settings[action.role] = action.address;
        if (present[action.role].setting) {
          rotateSettings.push(action.role);
          backup[action.role] = present[action.role].setting;
        }
      }
    }
    if (Object.keys(backup).length > 0) {
      const name = `oxide/${environment}/backup/legacy-key-import-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const file = path.join(temporary, 'backup.json');
      writeFileSync(file, JSON.stringify(backup), { mode: 0o600 });
      execFileSync(
        'aws',
        [
          'secretsmanager', 'create-secret', '--name', name, '--secret-string', `file://${file}`,
          '--region', site.region, '--no-cli-pager',
        ],
        { stdio: ['ignore', 'ignore', 'inherit'] },
      );
      console.log(`Backed up the replaced values to ${name}`);
    }
    if (Object.keys(keystores).length > 0) seed(environment, '--secrets-only', keystores, rotateSecrets);
    if (Object.keys(settings).length > 0) seed(environment, '--vars-only', settings, rotateSettings);
    // Each value must be there, as written.
    const after = presentState(environment);
    for (const action of actions) {
      if (action.writeSetting)
        requireValue(after[action.role].setting?.toLowerCase() === action.address, `${action.role} was not written`);
      if (action.writeKeystore)
        requireValue(after[action.role].keystore === action.address, `${action.role}_KEYSTORE was not written`);
    }
    console.log('Imported and read back every value.');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
