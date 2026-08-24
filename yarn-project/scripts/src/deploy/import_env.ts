import { parseEnvFlag, requireEnv } from '@oxide/deploy-lib/env.js';
import { ProtocolVersionState, SEED_INPUT_KEYS } from '@oxide/deploy-lib/state.js';

import { parseImportArgs } from './cli_args.js';
import { withProtocolVersionState } from './guards.js';

export const L1_IMPORT_KEYS = [
  'cert-manager',
  'nitro-validator',
  'test-token-address',
  'token-address',
  'price-feed',
] as const;

export const VERSION_IMPORT_KEYS = [
  'portal',
  'l2-token',
  'verifiers',
  'aztec-deployment',
  SEED_INPUT_KEYS.rollupVersion,
] as const;

const OPTIONAL_KEYS: ReadonlySet<string> = new Set([
  SEED_INPUT_KEYS.rollupVersion,
  'test-token-address',
  'token-address',
  'price-feed',
]);

export interface ImportItem {
  scope: 'l1' | 'version';
  key: string;
  value: string;
  current?: string;
  action: 'write' | 'skip-equal' | 'conflict';
}

function toItem(scope: 'l1' | 'version', key: string, value: string, current?: string): ImportItem {
  const action = current === undefined ? 'write' : current === value ? 'skip-equal' : 'conflict';
  return { scope, key, value, current, action };
}

export async function planImport(source: ProtocolVersionState, target: ProtocolVersionState): Promise<ImportItem[]> {
  const [sourceChain, targetChain] = await Promise.all([source.chainId(), target.chainId()]);
  if (sourceChain !== targetChain) {
    throw new Error(
      `chain-id mismatch: ${source.env} is on ${sourceChain} but ${target.env} is on ${targetChain} — ` +
        'these envs are on different L1s, refusing to import.',
    );
  }

  const items: ImportItem[] = [];
  const missing: string[] = [];

  for (const key of L1_IMPORT_KEYS) {
    const [value, current] = await Promise.all([source.optionalL1(key), target.optionalL1(key)]);
    if (!value) {
      if (!OPTIONAL_KEYS.has(key)) {
        missing.push(source.l1Param(key));
      }
      continue;
    }
    items.push(toItem('l1', key, value, current));
  }
  if (!items.some(i => i.scope === 'l1' && (i.key === 'token-address' || i.key === 'test-token-address'))) {
    missing.push(source.l1Param('token-address'));
  }

  for (const key of VERSION_IMPORT_KEYS) {
    const [value, current] = await Promise.all([source.getParam(key), target.getParam(key)]);
    if (!value) {
      if (!OPTIONAL_KEYS.has(key)) {
        missing.push(source.versionParam(key));
      }
      continue;
    }
    items.push(toItem('version', key, value, current));
  }

  if (missing.length > 0) {
    throw new Error(
      `source env '${source.env}' is missing required state:\n  ${missing.join('\n  ')}\n` +
        'Is the version label right, and is --from-profile pointed at the source account?',
    );
  }
  return items;
}

function targetParam(target: ProtocolVersionState, item: ImportItem): string {
  return item.scope === 'l1' ? target.l1Param(item.key) : target.versionParam(item.key);
}

export async function applyImport(
  target: ProtocolVersionState,
  items: readonly ImportItem[],
  force: boolean,
): Promise<void> {
  const conflicts = items.filter(i => i.action === 'conflict');
  if (conflicts.length > 0 && !force) {
    const lines = conflicts.map(i => `  ${targetParam(target, i)}: '${i.current}' != source '${i.value}'`);
    throw new Error(`target already has differing values (use --force to overwrite):\n${lines.join('\n')}`);
  }
  for (const item of items) {
    if (item.action === 'skip-equal') {
      continue;
    }
    if (item.scope === 'l1') {
      await target.putL1Param(item.key, item.value);
    } else {
      await target.putParam(item.key, item.value);
    }
  }
}

export async function importEnv(args: readonly string[]): Promise<void> {
  const a = parseImportArgs(args);
  const env = parseEnvFlag(args);
  const fromEnv = requireEnv(a.fromEnv);
  if (fromEnv === env && !a.fromProfile) {
    throw new Error('--from-env equals --env with no --from-profile — there is nothing to import.');
  }

  const target = await withProtocolVersionState(args, {
    version: a.version,
    banner: e =>
      `oxide protocol import: ${fromEnv}${a.fromProfile ? ` (profile ${a.fromProfile})` : ''} → ${e}, version=${a.version}`,
  });
  const source = ProtocolVersionState.forEnv(fromEnv, a.version, a.fromProfile);

  const items = await planImport(source, target);
  for (const item of items) {
    const marker = item.action === 'write' ? '+' : item.action === 'skip-equal' ? '=' : '!';
    console.log(`  ${marker} ${targetParam(target, item)} = ${item.value}`);
  }
  console.log('  (+ write, = already equal, ! differs on target)');

  if (a.plan) {
    console.log('\n--plan: no SSM writes.');
    return;
  }

  await applyImport(target, items, a.force);
  const written = items.filter(i => i.action !== 'skip-equal').length;
  console.log(`\nImported ${written} parameter(s) into '${env}' (${items.length - written} already equal).`);
  console.log(`Next: oxide env apply --env ${env} --version ${a.version} --from protocol:enclave-fleet`);
}
