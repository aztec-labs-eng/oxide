import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Anchored on the workspace root (the directory holding the lockfile) rather than a count of `..`
 * hops: the store must land in the same place whether this module runs from `src` under jest or from
 * `dest`, and must not silently move to a different directory if the file is ever relocated.
 */
function workspaceRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, 'yarn.lock'))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`account_store: no yarn.lock above ${fileURLToPath(import.meta.url)}`);
    }
    dir = parent;
  }
  return dir;
}

/** `yarn-project/.accounts` — gitignored; holds L2 account secrets. */
const ACCOUNTS_DIR = path.join(workspaceRoot(), '.accounts');

export type StoredAccount = {
  alias: string;
  secret: string; // hex Fr
  salt: string; // hex Fr
  address: string; // hex AztecAddress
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
    address: AztecAddress.fromStringUnsafe(stored.address),
  };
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
