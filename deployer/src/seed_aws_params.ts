// Seed manifest-owned SSM Strings and Secrets Manager values. Terraform first creates secret containers.
// Existing values are retained unless --rotate is explicit. Generated identity pairs are one JSON version.
import {
  getSchnorrAccountContractAddress,
  getSchnorrInitializerlessAccountContractAddress,
} from '@aztec-labs/accounts/schnorr';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { sha512ToGrumpkinScalar } from '@aztec-labs/foundation/crypto/sha512';
import { deriveMasterMessageSigningSecretKey } from '@aztec-labs/stdlib/keys';

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { claimFpcPasswordBytes } from './bridge/derive_claim_fpc_address.js';
import {
  type Entry,
  type Section,
  aws,
  awsOrMissing,
  checkAccount,
  checkUnitId,
  entries,
  entryFor,
  parameterPath,
  secretName,
  unitKind,
  unitKinds,
} from './lib/aws_param_helpers.js';

const usage =
  'usage: seed_aws_params ENVIRONMENT [--unit UNIT_ID [--kind fleet|operator|relayer]] [--vars-only|--secrets-only] ' +
  '[--only NAME[,NAME]...] [--rotate NAME]...';

export async function seedAwsParams(args: string[]): Promise<void> {
  args = [...args];
  const environmentInput = args.shift();
  let unitId: string | undefined;
  let kindArg: string | undefined;
  let section: Section | undefined;
  const rotated = new Set<Entry>();
  // With --only, the seeder visits only the named inputs, so a caller that writes some values creates no others.
  let only: Set<Entry> | undefined;
  while (args.length) {
    if (args[0] === '--vars-only' || args[0] === '--secrets-only') {
      const next = args.shift() === '--vars-only' ? 'vars' : 'secrets';
      if (section && section !== next) throw new Error(usage);
      section = next;
      continue;
    }
    const [flag, value] = args.splice(0, 2);
    if (flag === '--unit' && value && !unitId) unitId = checkUnitId(value);
    else if (flag === '--kind' && value && !kindArg) kindArg = value;
    else if (flag === '--rotate' && value) rotated.add(entryFor(value));
    else if (flag === '--only' && value && !only) only = new Set(value.split(',').map(name => entryFor(name)));
    else throw new Error(usage);
  }
  if (!environmentInput || environmentInput.startsWith('--') || (kindArg && !unitId)) throw new Error(usage);
  const environment: string = environmentInput;
  const unit = unitId ? unitKinds[unitKind(unitId, kindArg)] : undefined;
  checkAccount(environment);

  const selected = entries.filter(
    entry =>
      !entry.ref &&
      !entry.managedBy &&
      (unitId ? entry.scope === 'unit' && entry.unit === unit : entry.scope === 'environment') &&
      (!section || entry.section === section) &&
      (!only || only.has(entry)),
  );
  for (const entry of only ?? []) {
    if (!selected.includes(entry)) throw new Error(`${entry.name} cannot be seeded here`);
  }
  for (const entry of rotated) {
    if (!selected.includes(entry)) throw new Error(`${entry.name} cannot be rotated here`);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'oxide-deploy-seed-'));
  const schnorrSigningKey = (secret: Fr) =>
    sha512ToGrumpkinScalar([secret, sha256(Buffer.from('schnorr_signing_key')).readUInt32BE(0)]);

  function supplied(entry: Entry): string | undefined {
    const direct = process.env[entry.name];
    const file = process.env[`${entry.name}_FILE`];
    if (direct && file) throw new Error(`Set only ${entry.name} or ${entry.name}_FILE`);
    if (file) return readFileSync(file, 'utf8');
    return direct || entry.value;
  }

  async function generate(entry: Entry): Promise<[string | undefined, string]> {
    const provided = supplied(entry);
    if (provided) return [provided, entry.kind === 'input' ? '' : 'operator supplied'];
    switch (entry.kind) {
      case 'input':
        return [undefined, ''];
      case 'ethereum-key': {
        const wallet = (
          JSON.parse(execFileSync('cast', ['wallet', 'new', '--json'], { encoding: 'utf8' })) as {
            private_key: string;
            address: string;
          }[]
        )[0]!;
        return [wallet.private_key, `address ${wallet.address}`];
      }
      case 'ethereum-keystore': {
        const password = randomBytes(32).toString('base64url');
        const wallet = (
          JSON.parse(
            execFileSync('cast', ['wallet', 'new', '--json', scratch, 'keystore'], {
              encoding: 'utf8',
              env: { ...process.env, CAST_PASSWORD: password },
            }),
          ) as { path: string; address: string }[]
        )[0]!;
        return [JSON.stringify({ keystore: readFileSync(wallet.path, 'utf8'), password }), `address ${wallet.address}`];
      }
      case 'aztec-key': {
        const secret = Fr.random();
        const address = await getSchnorrInitializerlessAccountContractAddress(
          deriveMasterMessageSigningSecretKey(secret),
          Fr.ZERO,
          secret,
        );
        return [secret.toString(), `address ${address}`];
      }
      case 'claim-fpc-password':
        return [randomBytes(24).toString('base64url').slice(0, 31), ''];
      case 'aztec-initializerless-account': {
        const [secret, salt] = [Fr.random(), Fr.random()];
        const address = await getSchnorrInitializerlessAccountContractAddress(
          deriveMasterMessageSigningSecretKey(secret),
          salt,
          secret,
        );
        return [JSON.stringify({ secret: secret.toString(), salt: salt.toString() }), `address ${address}`];
      }
      case 'aztec-schnorr-account': {
        const [secret, salt] = [Fr.random(), Fr.random()];
        const address = await getSchnorrAccountContractAddress(schnorrSigningKey(secret), salt, secret);
        return [
          JSON.stringify({ secret: secret.toString(), salt: salt.toString() }),
          `address ${address} (deploy and fund it before use)`,
        ];
      }
      case 'db-credential':
        return [JSON.stringify({ username: entry.username, password: randomBytes(32).toString('base64url') }), ''];
      default:
        throw new Error(`Unsupported generator for ${entry.name}: ${entry.kind}`);
    }
  }

  function existing(entry: Entry): boolean {
    if (entry.section === 'vars') {
      const parameter = awsOrMissing<{ Parameter?: { Type?: string } }>(environment, [
        'ssm',
        'get-parameter',
        '--name',
        parameterPath(environment, unitId, entry.name),
      ])?.Parameter;
      if (parameter && parameter.Type !== 'String') throw new Error(`${entry.name} must be an SSM String`);
      return Boolean(parameter);
    }
    const name = secretName(environment, unitId, entry.name);
    if (!awsOrMissing(environment, ['secretsmanager', 'describe-secret', '--secret-id', name])) {
      throw new Error(`Secret container ${name} is missing; apply its Terraform root first`);
    }
    return Boolean(awsOrMissing(environment, ['secretsmanager', 'get-secret-value', '--secret-id', name]));
  }

  function write(entry: Entry, value: string, overwrite: boolean): void {
    const input = join(scratch, 'value');
    writeFileSync(input, value, { mode: 0o600 });
    try {
      if (entry.section === 'vars') {
        aws(environment, [
          'ssm',
          'put-parameter',
          '--name',
          parameterPath(environment, unitId, entry.name),
          '--type',
          'String',
          '--value',
          value,
          ...(overwrite ? ['--overwrite'] : []),
        ]);
      } else {
        aws(environment, [
          'secretsmanager',
          'put-secret-value',
          '--secret-id',
          secretName(environment, unitId, entry.name),
          '--secret-string',
          `file://${input}`,
        ]);
      }
    } finally {
      rmSync(input, { force: true });
    }
  }

  function validate(entry: Entry, value: string): void {
    if (typeof value !== 'string' || !value || value.startsWith('REPLACE_')) {
      throw new Error(`${entry.name} needs a nonempty, nonplaceholder value`);
    }
    if (entry.section === 'vars' && /[\r\n\0]/.test(value)) throw new Error(`${entry.name} must be one line`);
    if (entry.kind === 'claim-fpc-password') claimFpcPasswordBytes(value);
    if (entry.section === 'secrets' && entry.fields) {
      let object: Record<string, unknown>;
      try {
        object = JSON.parse(value) as Record<string, unknown>;
      } catch {
        throw new Error(`${entry.name} must be JSON`);
      }
      const fields = Array.isArray(entry.fields) ? entry.fields : Object.values(entry.fields);
      if (
        !object ||
        typeof object !== 'object' ||
        fields.some(field => typeof object[field] !== 'string' || !object[field])
      ) {
        throw new Error(`${entry.name} has missing or empty fields`);
      }
    }
  }

  const missing: string[] = [];
  try {
    for (const entry of selected) {
      const rotate = rotated.has(entry);
      const hasValue = existing(entry);
      if (hasValue && !rotate) {
        console.log(`skip ${entry.name} (already present)`);
        continue;
      }
      if (entry.default && !rotate && !supplied(entry)) {
        console.log(`skip ${entry.name} (uses ${entry.default})`);
        continue;
      }
      const [value, note] = await generate(entry);
      if (value === undefined || value === '') {
        if (!entry.optional && !entry.requiredWhen) missing.push(entry.name);
        continue;
      }
      validate(entry, value);
      write(entry, value, hasValue);
      console.log(`${rotate ? 'rotate' : 'create'} ${entry.name}${note ? `; ${note}` : ''}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (missing.length) {
    console.error(`No value for: ${missing.join(', ')}. Set them in the process environment and rerun.`);
    process.exitCode = 1;
  }
}
