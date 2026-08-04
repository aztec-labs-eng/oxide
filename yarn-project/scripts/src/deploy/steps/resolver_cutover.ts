import { createEthereumChain } from '@aztec/ethereum/chain';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/aws_env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { EnvState, ccipGatewayUrl } from '@oxide/deploy-lib/env_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import {
  readResolver,
  updateResolverDepositPool,
  updateResolverL2Address,
  updateResolverUrl,
} from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import { stageResolverGateway } from '../../lib/stage_resolver_gateway.js';
import { stageServices } from '../../lib/stage_services.js';
import type { StepOpts } from '../cli_args.js';
import { run as ensureL2Account } from '../ensure_l2_account.js';

/**
 * Re-points the env's resolver on-chain resolver record at this version and restarts resolver-service against its
 * SIPABroadcaster. Idempotent; the previous version's relayer and services keep running.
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
    envState.getAccountRegistry(),
    versionState.getPool(),
    versionState.getL2SipaBroadcaster(),
  ]);
  if (!registry) {
    throw new Error('no env AccountRegistry recorded — run the env deploy first.');
  }
  if (!pool) {
    throw new Error(`no Pool for '${version}' — run the 01-l1 step first.`);
  }
  if (!l2SipaBroadcaster) {
    throw new Error(`no L2 SIPABroadcaster for '${version}' — run the 02-l2 step first.`);
  }

  const elastic = Boolean(await envState.getResolverGatewayFunctionName());

  if (plan) {
    console.log(
      `--plan: would provision the resolver L2 account, re-point the resolver record (pool ${pool} + ` +
        `resolver L2 publishing address + CCIP URL) and (re)start the resolver ` +
        `${elastic ? 'watcher + elastic gateway fleet' : 'service'} against version '${version}' ` +
        `(SIPABroadcaster ${l2SipaBroadcaster}). No txs, no service changes.`,
    );
    return;
  }

  // The image's gateway has no in-process rate limiter, so staging the single-process service without the shared
  // limiter store would crash-loop it and take the live resolver down mid-step. Refuse before mutating anything.
  if (!elastic) {
    throw new Error(
      `env '${env}' has no resolver-gateway substrate in SSM — apply infra/bootstrap first ` +
        `(deploy/prod-runbook.md §4b step 1), then re-run this step.`,
    );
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

  // 3. Cut the resolver over to this version's SIPABroadcaster config. It broadcasts from the same
  // `l2Account` whose address was just written to the resolver record above.
  //
  // Envs whose bootstrap has provisioned the elastic gateway run the split posture: the svc host keeps only the
  // deposit watcher/broadcaster (on the shared SQL store) and a separate fleet serves CCIP. Envs without that
  // substrate stay on the single-process service.
  const aztecNodeUrl = await versionState.aztecNodeUrl();
  const sponsoredFpc = profileFor(env).feePayment === 'sponsored' ? await versionState.sponsoredFpc() : undefined;
  const dbUrl = elastic ? await envState.resolverDbUrl() : undefined;

  console.error(
    `Starting resolver ${elastic ? 'watcher (split)' : 'service (single-process)'} for '${version}': ` +
      `sipaBroadcaster=${l2SipaBroadcaster} node=${aztecNodeUrl}`,
  );
  await stageServices(envState, {
    force,
    resolver: {
      aztecNodeUrl,
      sipaBroadcasterAddress: l2SipaBroadcaster,
      l2AccountSecret: l2Account.secret,
      l2AccountSalt: l2Account.salt,
      sponsoredFpcAddress: sponsoredFpc,
      dataDir: `/var/lib/${elastic ? 'oxide-resolver-watcher' : 'oxide-resolver-service'}/${version}`,
      mode: elastic ? 'watcher' : 'all',
      dbUrl,
    },
  });

  // 4. Gateway fleet, after the watcher: until the watcher has seeded its scan cursor the gateway refuses to hand out
  // SIPAs, since a resolution predating the cursor could receive a deposit nothing ever scans for.
  if (elastic) {
    await stageResolverGateway(envState, { force });
  }

  // 5. Point the resolver record at whichever gateway the env's infra currently publishes. Idempotent, and it is this
  //    write that performs (or rolls back) the cutover — see deploy/prod-runbook.md for the ordering constraints on
  //    prod, where an unsequenced flip can hand one SIPA to two senders.
  const url = ccipGatewayUrl(await envState.resolverServiceUrl());
  if (record.url === url) {
    console.error(`Resolver record already points at ${url}.`);
  } else {
    console.error(`Setting resolver ${owner.address} URL ${record.url} -> ${url}`);
    await updateResolverUrl(wallet, publicClient, registry as Address, url);
    console.error('URL update confirmed.');
  }

  console.error(`Resolver cutover complete for '${version}'.`);
}

runAsScript(import.meta.url, run);
