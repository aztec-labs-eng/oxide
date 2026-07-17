import { createEthereumChain } from '@aztec/ethereum/chain';

import { readResolver, updateResolverDepositPool, updateResolverL2Address } from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { profileFor } from '../../lib/env_profile.js';
import { EnvState } from '../../lib/env_state.js';
import { stageServices } from '../../lib/stage_services.js';
import { VersionState } from '../../lib/state.js';
import type { StepOpts } from '../cli_args.js';
import { run as ensureL2Account } from '../ensure_l2_account.js';

/**
 * The env↔version seam: makes a fully-deployed version live for stealth deposits. Three parts, all
 * idempotent:
 *
 *  1. Provision the version's resolver L2 account — the account resolver-service broadcasts SIPA
 *     notes from — exactly like the operator account (`ensure_l2_account` with role `resolver`):
 *     keypair pinned in version SSM, deployed sponsored or, on fee-juice envs, funded by bridging
 *     fee juice from the deployer and deployed claim-and-pay.
 *  2. Re-point the env's single resolver record from its signup-time placeholders to this version's
 *     real values, as the record-owner key: the deposit Pool (`updateResolverDepositPool`) and the
 *     resolver's L2 publishing account (`updateResolverL2Address`), which is version-scoped. Until
 *     this runs, resolution dereferences the placeholder pool and reverts.
 *  3. Start (or cut over) resolver-service against this version's SIPABroadcaster config — the version's
 *     Aztec node and L2 SIPABroadcaster, on a version-scoped data dir. Re-runs the service staging with
 *     the SIPABroadcaster block present, which flips the unit from staged-disabled to running. Broadcast
 *     fees come from the version's sponsored FPC, or on fee-juice envs from the resolver L2 account's own
 *     bridged balance.
 *
 * The relayer is not touched here: each version runs its own relayer host, started by the relayer
 * step, so the previous version's relayer keeps running while the resolver points at this one.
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
    throw new Error(`resolver-cutover: requires an AWS env, got --env ${env}.`);
  }
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const envState = EnvState.forEnv(env);
  const versionState = VersionState.forEnv(env, version);

  const [registry, pool, l2SipaBroadcaster] = await Promise.all([
    envState.getRegistry(),
    versionState.getPool(),
    versionState.getL2SipaBroadcaster(),
  ]);
  if (!registry) {
    throw new Error('no env Registry recorded — run the env deploy first.');
  }
  if (!pool) {
    throw new Error(`no Pool for '${version}' — run the 01-l1 step first.`);
  }
  if (!l2SipaBroadcaster) {
    throw new Error(`no L2 SIPABroadcaster for '${version}' — run the 02-l2 step first.`);
  }

  if (plan) {
    console.log(
      `--plan: would provision the resolver L2 account, re-point the resolver record (pool ${pool} + ` +
        `resolver L2 publishing address) and (re)start resolver-service against version '${version}' ` +
        `(SIPABroadcaster ${l2SipaBroadcaster}). No txs, no service changes.`,
    );
    return;
  }

  // 1. Provision the resolver's L2 account so the record below never points at a non-existent
  // account and resolver-service never has to deploy or fund anything itself.
  const l2Account = await ensureL2Account({ env, version, role: 'resolver' });

  // 2. Re-point the resolver record's deposit pool and L2 publishing account (both idempotent).
  const [chainId, l1RpcUrl, recordOwnerKey] = await Promise.all([
    envState.chainId(),
    envState.l1RpcUrl(),
    envState.resolverRecordOwnerKey(),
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

  // The resolver broadcasts SIPA notes from this account; recipients register it as a note sender.
  if (record.l2Address.toLowerCase() === l2Account.address.toLowerCase()) {
    console.error(`Resolver record already points at L2 address ${l2Account.address}.`);
  } else {
    console.error(`Setting resolver ${owner.address} L2 address ${record.l2Address} -> ${l2Account.address}`);
    await updateResolverL2Address(wallet, publicClient, registry as Address, l2Account.address as Hex);
    console.error('L2 address update confirmed.');
  }

  // 3. Cut resolver-service over to this version's SIPABroadcaster config. It broadcasts from the same
  // `l2Account` whose address was just written to the resolver record above.
  const aztecNodeUrl = await versionState.aztecNodeUrl();
  const sponsoredFpc = profileFor(env).feePayment === 'sponsored' ? await versionState.sponsoredFpc() : undefined;
  console.error(
    `Starting resolver-service for '${version}': sipaBroadcaster=${l2SipaBroadcaster} node=${aztecNodeUrl}`,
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
  });
  console.error(`Resolver cutover complete for '${version}'.`);
}

runAsScript(import.meta.url, run);
