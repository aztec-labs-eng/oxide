import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState, ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import {
  readResolver,
  updateResolverDepositPool,
  updateResolverL2Address,
  updateResolverUrl,
} from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { applyDeploymentEnvStack } from '../../lib/deployment_env_stack.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { smokeResolverGateway } from '../../lib/stage_resolver_gateway.js';
import { stageServices } from '../../lib/stage_services.js';
import type { StepOpts } from '../cli_args.js';
import { run as ensureL2Account } from '../ensure_l2_account.js';

/**
 * Re-points the deployment env's on-chain resolver record at this version and restarts resolver-service
 * against its SIPABroadcaster. Idempotent; the previous version's relayer and services keep running.
 *
 *   --deployment-env dev --version v4 [--force] [--plan]
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const deploymentEnvState = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const versionState = VersionState.forDeploymentEnv(deploymentEnv, version);

  const [registry, pool, l2SipaBroadcaster] = await Promise.all([
    deploymentEnvState.getAccountRegistry(),
    versionState.getPool(),
    versionState.getL2SipaBroadcaster(),
  ]);
  if (!registry) {
    throw new Error('no deployment-env AccountRegistry recorded — run the deployment-env deploy first.');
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
        `resolver L2 publishing address + CCIP URL) and (re)start the resolver watcher + elastic gateway fleet ` +
        `against version '${version}' (SIPABroadcaster ${l2SipaBroadcaster}). No txs, no service changes.`,
    );
    return;
  }

  // 1. Provision the resolver's L2 account so the record below never points at a non-existent
  // account and resolver-service never has to deploy or fund anything itself.
  const l2Account = await ensureL2Account({ deploymentEnv, version, role: 'resolver' });

  // 2. Re-point the resolver record's deposit pool and L2 publishing account (both idempotent).
  const [chainId, l1RpcUrl, recordOwnerKey] = await Promise.all([
    deploymentEnvState.chainId(),
    deploymentEnvState.l1RpcUrl(),
    deploymentEnvState.resolverRecordOwnerKey(),
  ]);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(recordOwnerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });

  const record = await readResolver(publicClient, registry as Address, owner.address);
  if (!record.url) {
    throw new Error(`no resolver record for ${owner.address} — run the deployment-env 03-resolver-signup step first.`);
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
  // The two halves are split: the svc host keeps only the deposit watcher/broadcaster (on the shared SQL
  // store) and the elastic gateway fleet serves CCIP.
  const aztecNodeUrl = await versionState.aztecNodeUrl();

  // Both halves run the same image, and one apply covers the host and the gateway — so the stack is
  // converged once here, and the two halves are then brought up in order below.
  const stack = await applyDeploymentEnvStack(deploymentEnvState, { force });

  console.error(
    `Starting resolver watcher for '${version}': sipaBroadcaster=${l2SipaBroadcaster} node=${aztecNodeUrl}`,
  );
  await stageServices(deploymentEnvState, stack, {
    resolver: {
      aztecNodeUrl,
      sipaBroadcasterAddress: l2SipaBroadcaster,
      l2AccountSecret: l2Account.secret,
      l2AccountSalt: l2Account.salt,
      dataDir: `/var/lib/oxide-resolver-watcher/${version}`,
    },
  });

  // 4. Gateway health, after the watcher: until the watcher has seeded its scan cursor the gateway refuses to hand out
  // SIPAs, since a resolution predating the cursor could receive a deposit nothing ever scans for.
  await smokeResolverGateway(deploymentEnvState);

  // 5. Point the resolver record at whichever gateway the deployment env's infra currently publishes.
  //    Idempotent, and it is this write that performs (or rolls back) the cutover: on prod an unsequenced flip
  //    can hand one SIPA to two senders, which is why steps 3 and 4 above must both be live first.
  const url = ccipGatewayUrl(await deploymentEnvState.resolverServiceUrl());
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
