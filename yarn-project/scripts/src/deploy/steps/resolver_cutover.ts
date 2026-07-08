import { getSchnorrAccountContractAddress } from '@aztec/accounts/schnorr';
import { Fr } from '@aztec/aztec.js/fields';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { readResolver, updateResolverDepositPool, updateResolverL2Address } from '@oxide/l1-contracts';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { EnvState } from '../../lib/env_state.js';
import { stageServices } from '../../lib/stage_services.js';
import { VersionState } from '../../lib/state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * The env↔version seam: makes a fully-deployed version live for stealth deposits. Two parts, both
 * idempotent:
 *
 *  1. Re-point the env's single resolver record from its signup-time placeholders to this version's
 *     real values, as the record-owner key: the deposit Pool (`updateResolverDepositPool`) and the
 *     resolver's L2 publishing account (`updateResolverL2Address`), which is version-scoped. Until
 *     this runs, resolution dereferences the placeholder pool and reverts.
 *  2. Start (or cut over) resolver-service against this version's SIPABroadcaster config — the version's
 *     Aztec node, L2 SIPABroadcaster, and sponsored FPC, on a version-scoped data dir. Re-runs the service
 *     staging with the SIPABroadcaster block present, which flips the unit from staged-disabled to running.
 *  3. Start (or cut over) oxide-relayer against this version's env-registry entry, Aztec node, and
 *     SubsidyManager, on a version-scoped SQLite state path.
 *
 * Runs once the version's contracts + registry are published, making it live for stealth deposits.
 * The final smoke step then exercises the now-live version end to end.
 *
 *   --env dev --version v4 [--force] [--plan]
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!isAwsEnv(env)) {
    throw new Error(`resolver-cutover: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const envState = EnvState.forEnv(env);
  const versionState = VersionState.forEnv(env, version);

  const [registry, pool, subsidyManager, l2SipaBroadcaster] = await Promise.all([
    envState.getRegistry(),
    versionState.getPool(),
    versionState.getSubsidyManager(),
    versionState.getL2SipaBroadcaster(),
  ]);
  if (!registry) {
    throw new Error('no env Registry recorded — run the env deploy first.');
  }
  if (!pool) {
    throw new Error(`no Pool for '${version}' — run the 01-l1 step first.`);
  }
  if (!subsidyManager) {
    throw new Error(`no SubsidyManager for '${version}' — run the 01-l1 step first.`);
  }
  if (!l2SipaBroadcaster) {
    throw new Error(`no L2 SIPABroadcaster for '${version}' — run the 02-l2 step first.`);
  }

  if (plan) {
    console.log(
      `--plan: would re-point the resolver record (pool ${pool} + resolver L2 publishing address) and ` +
        `(re)start resolver-service against version '${version}' (SIPABroadcaster ${l2SipaBroadcaster}) and ` +
        `oxide-relayer (SubsidyManager ${subsidyManager}). ` +
        `No txs, no service changes.`,
    );
    return;
  }

  // 1. Re-point the resolver record's deposit pool and L2 publishing account (both idempotent).
  const [chainId, l1RpcUrl, recordOwnerKey, l2Account] = await Promise.all([
    envState.chainId(),
    envState.l1RpcUrl(),
    envState.resolverRecordOwnerKey(),
    envState.resolverL2Account(),
  ]);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(recordOwnerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });

  const record = await readResolver(publicClient, registry as Address, owner.address);
  if (!record.url) {
    throw new Error(`no resolver record for ${owner.address} — run the env 03-resolver-signup step first.`);
  }

  if (record.depositPool.toLowerCase() === pool.toLowerCase()) {
    console.error(`Resolver record already points at pool ${pool}.`);
  } else {
    console.error(`Re-pointing resolver ${owner.address} deposit pool ${record.depositPool} -> ${pool}`);
    await updateResolverDepositPool(wallet, publicClient, registry as Address, pool as Address);
    console.error('Re-point confirmed.');
  }

  // The resolver broadcasts SIPA notes from this account; recipients register it as a note sender. It is
  // derived from the same keypair the resolver-service signs broadcasts with (below), so the two match.
  const l2Secret = Fr.fromString(l2Account.secret);
  const resolverL2Address = (
    await getSchnorrAccountContractAddress(deriveSchnorrSigningKey(l2Secret), Fr.fromString(l2Account.salt), l2Secret)
  ).toString();
  if (record.l2Address.toLowerCase() === resolverL2Address.toLowerCase()) {
    console.error(`Resolver record already points at L2 address ${resolverL2Address}.`);
  } else {
    console.error(`Setting resolver ${owner.address} L2 address ${record.l2Address} -> ${resolverL2Address}`);
    await updateResolverL2Address(wallet, publicClient, registry as Address, resolverL2Address as Hex);
    console.error('L2 address update confirmed.');
  }

  // 2. Cut resolver-service over to this version's SIPABroadcaster config. It broadcasts from the same
  // `l2Account` whose address was just written to the resolver record above.
  const [aztecNodeUrl, sponsoredFpc] = await Promise.all([versionState.aztecNodeUrl(), versionState.sponsoredFpc()]);
  console.error(
    `Starting resolver-service + relayer for '${version}': ` +
      `sipaBroadcaster=${l2SipaBroadcaster} subsidyManager=${subsidyManager} node=${aztecNodeUrl}`,
  );
  await stageServices(envState, {
    force,
    resolver: {
      aztecNodeUrl,
      sipaBroadcasterAddress: l2SipaBroadcaster,
      l2AccountSecret: l2Account.secret,
      l2AccountSalt: l2Account.salt,
      sponsoredFpcAddress: sponsoredFpc,
      dataDir: `/var/lib/oxide-resolver-service/${version}`,
    },
    relayer: {
      version,
      aztecNodeUrl,
      subsidyManager,
      statePath: `/var/lib/oxide-relayer/${version}/oxide-relayer.sqlite3`,
    },
  });
  console.error(`Resolver + relayer cutover complete for '${version}'.`);
}

runAsScript(import.meta.url, run);
