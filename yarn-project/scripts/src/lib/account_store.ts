import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ACCOUNTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.accounts');

export type StoredAccount = {
  alias: string;
  secret: string; // hex Fr
  salt: string; // hex Fr
  address: string; // hex AztecAddress
  /** L1 ERC-4337 smart-account address, set once the account is bootstrapped + upgraded to its r1 key. */
  l1Account?: string;
  /** P-256 WebAuthn signer the account was upgraded to. `secret` is the r1 private scalar (hex bytes32). */
  r1?: { secret: string; qx: string; qy: string };
  /** secp256k1 scalar (hex bytes32) whose point is the user's stealth key in the Registry record. */
  stealthSecret?: string;
};

function ensureDir(): void {
  if (!existsSync(ACCOUNTS_DIR)) {
    mkdirSync(ACCOUNTS_DIR, { recursive: true });
  }
}

function pathFor(alias: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(alias)) {
    throw new Error(`Invalid alias '${alias}'. Use letters, digits, underscore, hyphen.`);
  }
  return path.join(ACCOUNTS_DIR, `${alias}.json`);
}

export function exists(alias: string): boolean {
  return existsSync(pathFor(alias));
}

export function load(alias: string): { secret: Fr; salt: Fr; address: AztecAddress } {
  const file = pathFor(alias);
  if (!existsSync(file)) {
    throw new Error(
      `No account named '${alias}'. Run \`yarn workspace @oxide/scripts deploy:create-l2-account ${alias}\` first.`,
    );
  }
  const stored: StoredAccount = JSON.parse(readFileSync(file, 'utf8'));
  return {
    secret: Fr.fromHexString(stored.secret),
    salt: Fr.fromHexString(stored.salt),
    address: AztecAddress.fromString(stored.address),
  };
}

/** Read the full stored record (including the L1 / r1 / stealth extension fields), unparsed. */
export function loadStored(alias: string): StoredAccount {
  const file = pathFor(alias);
  if (!existsSync(file)) {
    throw new Error(`No account named '${alias}'.`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as StoredAccount;
}

/** Merge `patch` into the stored record, preserving existing fields. */
export function update(alias: string, patch: Partial<StoredAccount>): void {
  const next = { ...loadStored(alias), ...patch };
  writeFileSync(pathFor(alias), JSON.stringify(next, null, 2) + '\n');
}

export function listAll(): string[] {
  if (!existsSync(ACCOUNTS_DIR)) {
    return [];
  }
  return readdirSync(ACCOUNTS_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => f.slice(0, -'.json'.length));
}

/** Remove a stored alias if present. Returns true when a file was deleted. */
export function remove(alias: string): boolean {
  const file = pathFor(alias);
  if (!existsSync(file)) {
    return false;
  }
  rmSync(file);
  return true;
}

export function save(alias: string, secret: Fr, salt: Fr, address: AztecAddress): void {
  ensureDir();
  const stored: StoredAccount = {
    alias,
    secret: secret.toString(),
    salt: salt.toString(),
    address: address.toString(),
  };
  writeFileSync(pathFor(alias), JSON.stringify(stored, null, 2) + '\n');
}
