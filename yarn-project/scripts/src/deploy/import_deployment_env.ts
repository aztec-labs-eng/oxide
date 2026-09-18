import { parseDeploymentEnvFlag, requireDeploymentEnv } from '@oxide/deploy-lib/deployment_env.js';
import { SEED_INPUT_KEYS, VersionState } from '@oxide/deploy-lib/state.js';

import { parseImportArgs } from './cli_args.js';
import { withVersionState } from './guards.js';

/**
 * Copy a deployed version's chain-bound state from another deployment env — possibly in another AWS account —
 * into this one, so a deployment env can serve contracts it did not deploy itself. This is the re-homing
 * primitive: the L1/L2 contracts live on their chains, not in an AWS account, so moving a live
 * deployment between accounts is a state copy plus a fresh enclave, never a redeploy.
 *
 *   deploy/deploy import --deployment-env staging --version v4 --from-deployment-env dev --from-profile oxide
 *     [--plan] [--force]
 *
 * What is copied: the shared L1 handles (cert-manager, nitro-validator, the token address, price-feed) and the
 * version's contract addresses + seed inputs (portal, l2-token, verifiers, aztec-deployment,
 * aztec-node-url, rollup-version). What is not: pcr0, enclave-url, and the
 * L2 operator pair — those are bound to the target's own enclave host and are produced by its
 * 00-enclave-image / 03-enclave-fleet / 04-register steps — and the relayer key: the target seeds its own (`seed
 * --relayer-key`), because both deployment envs' relayers can run at once and sharing a signer would race on
 * L1 nonces. chain-id is asserted equal, never copied: the target's bootstrap wrote its own, and a
 * mismatch means the deployment envs are on different L1s.
 *
 * The source is read with `--from-profile` credentials (`aws configure export-credentials`); the
 * target uses the ambient credentials like every other subcommand, and the usual account guard
 * confirms they match the target env's account. Idempotent: values already equal on the target are
 * skipped; differing target values refuse to be clobbered without `--force`.
 */

/** l1Param keys copied verbatim (chain-id is asserted, not copied). The token keys, `price-feed` and
 * `aztec-registry` are individually optional, but the source must have at least one token key. */
export const L1_IMPORT_KEYS = [
  'cert-manager',
  'nitro-validator',
  'test-token-address',
  'token-address',
  'price-feed',
  'aztec-registry',
] as const;

/** versionParam keys copied verbatim: the L1/L2 deploy outputs plus the seed inputs. Only
 * rollup-version and the fpc-beneficiary pair may be absent on the source. */
export const VERSION_IMPORT_KEYS = [
  'portal',
  'l2-token',
  'verifiers',
  'aztec-deployment',
  SEED_INPUT_KEYS.aztecNodeUrl,
  SEED_INPUT_KEYS.rollupVersion,
  SEED_INPUT_KEYS.fpcBeneficiary,
  SEED_INPUT_KEYS.fpcBeneficiarySalt,
] as const;

const OPTIONAL_KEYS: ReadonlySet<string> = new Set([
  SEED_INPUT_KEYS.rollupVersion,
  SEED_INPUT_KEYS.fpcBeneficiary,
  SEED_INPUT_KEYS.fpcBeneficiarySalt,
  'test-token-address',
  'token-address',
  'price-feed',
  'aztec-registry',
]);

export interface ImportItem {
  /** 'l1' params land under /oxide/<deployment-env>/l1/, 'version' params under /oxide/<deployment-env>/versions/<v>/. */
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

/**
 * Read every importable key from the source and diff it against the target. Throws when the two
 * deployment envs disagree on chain-id or when a required source key is missing (a partial source is not a
 * deployment worth re-homing).
 */
export async function planImport(source: VersionState, target: VersionState): Promise<ImportItem[]> {
  const [sourceChain, targetChain] = await Promise.all([source.chainId(), target.chainId()]);
  if (sourceChain !== targetChain) {
    throw new Error(
      `chain-id mismatch: ${source.deploymentEnv} is on ${sourceChain} but ${target.deploymentEnv} is on ${targetChain} — ` +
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
    const [value, current] = await Promise.all([source.getVersionParam(key), target.getVersionParam(key)]);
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
      `source deployment env '${source.deploymentEnv}' is missing required state:\n  ${missing.join('\n  ')}\n` +
        'Is the version label right, and is --from-profile pointed at the source account?',
    );
  }
  return items;
}

function targetParam(target: VersionState, item: ImportItem): string {
  return item.scope === 'l1' ? target.l1Param(item.key) : target.versionParam(item.key);
}

/** Write the planned items to the target. Conflicting target values require `force`. */
export async function applyImport(target: VersionState, items: readonly ImportItem[], force: boolean): Promise<void> {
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
      await target.putVersionParam(item.key, item.value);
    }
  }
}

export async function importDeploymentEnv(args: readonly string[]): Promise<void> {
  const a = parseImportArgs(args);
  const deploymentEnv = parseDeploymentEnvFlag(args);
  const fromEnv = requireDeploymentEnv(a.fromEnv);
  if (fromEnv === deploymentEnv && !a.fromProfile) {
    throw new Error(
      '--from-deployment-env equals --deployment-env with no --from-profile — there is nothing to import.',
    );
  }

  const target = await withVersionState(args, {
    version: a.version,
    banner: e =>
      `oxide import: ${fromEnv}${a.fromProfile ? ` (profile ${a.fromProfile})` : ''} → ${e}, version=${a.version}`,
  });
  const source = VersionState.forDeploymentEnv(fromEnv, a.version, a.fromProfile);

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
  console.log(`\nImported ${written} parameter(s) into '${deploymentEnv}' (${items.length - written} already equal).`);
  console.log(`Next: deploy/deploy --deployment-env ${deploymentEnv} --version ${a.version} --only 00-enclave-image`);
  console.log(`Then: deploy/deploy --deployment-env ${deploymentEnv} --version ${a.version} --from 03-enclave-fleet`);
}
