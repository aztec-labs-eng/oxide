import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ClaimStore, FeeJuicePendingClaim } from './fee_juice.js';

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

/** A deposit to the alias that `ops:store-deposit` stored on L2. Decimal and hex strings, as `ops:deposit-only` writes. */
export type StoredDeposit = {
  amount: string;
  sharedSecretSalt: string;
  messageLeafIndex: string;
  messageKey: string;
};

export type StoredAccount = {
  alias: string;
  secret: string; // hex Fr
  salt: string; // hex Fr
  address: string; // hex AztecAddress
  /** Set between an L1 fee-juice bridge and its L2 claim; see {@link claimStore}. */
  pendingClaim?: FeeJuicePendingClaim;
  /** The deposits to the alias that a script must store in its PXE before it reads or spends the alias's balance. */
  deposits?: StoredDeposit[];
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

function read(alias: string): StoredAccount {
  const file = pathFor(alias);
  if (!existsSync(file)) {
    throw new Error(
      `No account named '${alias}'. Run \`yarn workspace @oxide/scripts deploy:create-l2-account ${alias}\` first.`,
    );
  }
  return JSON.parse(readFileSync(file, 'utf8')) as StoredAccount;
}

function write(stored: StoredAccount): void {
  ensureDir();
  writeFileSync(pathFor(stored.alias), JSON.stringify(stored, null, 2) + '\n');
}

export function load(alias: string): { secret: Fr; salt: Fr; address: AztecAddress } {
  const stored = read(alias);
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
  write({ alias, secret: secret.toString(), salt: salt.toString(), address: address.toString() });
}

/** The deposits recorded for `alias` (see {@link StoredAccount.deposits}). */
export function loadDeposits(alias: string): StoredDeposit[] {
  return read(alias).deposits ?? [];
}

/** Replace the deposits recorded for `alias`. */
export function saveDeposits(alias: string, deposits: StoredDeposit[]): void {
  const { deposits: _replaced, ...rest } = read(alias);
  write(deposits.length === 0 ? rest : { ...rest, deposits });
}

/**
 * The alias's fee-juice claim slot, kept in its `.accounts/` file so a crash between the L1 bridge
 * and the L2 claim resumes on the next run. Ad-hoc aliases are a local, single-operator concern —
 * the deployer funds a deployment's own accounts instead (`yarn deploy fund_l2_account`).
 */
export function claimStore(alias: string): ClaimStore {
  return {
    location: `${pathFor(alias)} (pendingClaim)`,
    get: () => Promise.resolve(read(alias).pendingClaim),
    set: claim => {
      write({ ...read(alias), pendingClaim: claim });
      return Promise.resolve();
    },
    clear: () => {
      const { pendingClaim: _dropped, ...rest } = read(alias);
      write(rest);
      return Promise.resolve();
    },
  };
}
