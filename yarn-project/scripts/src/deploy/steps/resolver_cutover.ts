import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState, ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { readAccountMetadataRegistry, readResolverOperator, setResolverOperator } from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import { stageResolverGateway } from '../../lib/stage_resolver_gateway.js';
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

  const [nameRegistry, portal, l2SipaBroadcaster, operationExecutor, depositSubsidyManager] = await Promise.all([
    deploymentEnvState.getNameRegistry(),
    versionState.getPortal(),
    versionState.getL2SipaBroadcaster(),
    versionState.getOperationExecutor(),
    versionState.getDepositSubsidyManager(),
  ]);
  if (!nameRegistry) {
    throw new Error('no deployment-env NameRegistry recorded — run the deployment-env deploy first.');
  }
  if (!portal) {
    throw new Error(`no Portal for '${version}' — run the 01-l1 step first.`);
  }
  if (!l2SipaBroadcaster) {
    throw new Error(`no L2 SIPABroadcaster for '${version}' — run the 02-l2 step first.`);
  }
  if (!operationExecutor) {
    throw new Error(`no OperationExecutor for '${version}' — run the 01-l1 step first.`);
  }

  if (plan) {
    console.log(
      `--plan: would provision the resolver L2 account, re-point the resolver record (Portal ${portal} + ` +
        `resolver L2 publishing address + CCIP URL) and (re)start the resolver watcher + elastic gateway fleet ` +
        `against version '${version}' (SIPABroadcaster ${l2SipaBroadcaster}). No txs, no service changes.`,
    );
    return;
  }

  // 1. Provision the resolver's L2 account so the record below never points at a non-existent
  // account and resolver-service never has to deploy or fund anything itself.
  const l2Account = await ensureL2Account({ deploymentEnv, version, role: 'resolver' });

  // 2. Re-point the resolver record's Portal and L2 publishing account (both idempotent).
  const [chainId, l1RpcUrl, recordOwnerKey] = await Promise.all([
    deploymentEnvState.chainId(),
    deploymentEnvState.l1RpcUrl(),
    deploymentEnvState.resolverRecordOwnerKey(),
  ]);
  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(recordOwnerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });

  // Operator entries live in the metadata registry the NameRegistry currently points at.
  const registry = await readAccountMetadataRegistry(publicClient, nameRegistry as Address);
  const record = await readResolverOperator(publicClient, registry, owner.address);
  if (!record.url) {
    throw new Error(`no resolver record for ${owner.address} — run the deployment-env 03-resolver-signup step first.`);
  }

  // The record is replaced wholesale (`setResolverOperator` is an upsert), so patch the read-back record and
  // rewrite it. The L2 address is the account the resolver broadcasts SIPA notes from; recipients register it as a
  // note sender.
  if (
    record.oxidePortal.toLowerCase() === portal.toLowerCase() &&
    record.l2Address.toLowerCase() === l2Account.address.toLowerCase()
  ) {
    console.error(`Resolver record already points at Portal ${portal} and L2 address ${l2Account.address}.`);
  } else {
    console.error(
      `Re-pointing resolver ${owner.address}: Portal ${record.oxidePortal} -> ${portal}, ` +
        `L2 address ${record.l2Address} -> ${l2Account.address}`,
    );
    record.oxidePortal = portal as Address;
    record.l2Address = l2Account.address as Hex;
    await setResolverOperator(wallet, publicClient, registry, record);
    console.error('Re-point confirmed.');
  }

  // 3. Cut the resolver over to this version's SIPABroadcaster config. It broadcasts from the same
  // `l2Account` whose address was just written to the resolver record above.
  //
  // The two halves are split: the svc host keeps only the deposit watcher/broadcaster (on the shared SQL
  // store) and the elastic gateway fleet serves CCIP.
  const [aztecNodeUrl, aztecNodeApiKey] = await Promise.all([
    versionState.aztecNodeUrl(),
    deploymentEnvState.aztecNodeApiKey(),
  ]);

  console.error(
    `Starting resolver watcher for '${version}': sipaBroadcaster=${l2SipaBroadcaster} node=${aztecNodeUrl} ` +
      `executor=${operationExecutor} subsidyManager=${depositSubsidyManager ?? '(none)'}`,
  );
  await stageServices(deploymentEnvState, {
    force,
    resolver: {
      aztecNodeUrl,
      aztecNodeApiKey,
      sipaBroadcasterAddress: l2SipaBroadcaster,
      l2AccountSecret: l2Account.secret,
      l2AccountSalt: l2Account.salt,
      operationExecutor,
      depositSubsidyManager,
      dataDir: `/var/lib/oxide-resolver-watcher/${version}`,
      version,
    },
  });

  // 4. Gateway fleet, after the watcher: until the watcher has seeded its scan cursor the gateway refuses to hand out
  // SIPAs, since a resolution predating the cursor could receive a deposit nothing ever scans for.
  await stageResolverGateway(deploymentEnvState, { force, serviceVersion: version });

  // 5. Point the resolver record at whichever gateway the deployment env's infra currently publishes.
  //    Idempotent, and it is this write that performs (or rolls back) the cutover: on prod an unsequenced flip
  //    can hand one SIPA to two senders, which is why steps 3 and 4 above must both be live first.
  const url = ccipGatewayUrl(await deploymentEnvState.resolverServiceUrl());
  if (record.url === url) {
    console.error(`Resolver record already points at ${url}.`);
  } else {
    console.error(`Setting resolver ${owner.address} URL ${record.url} -> ${url}`);
    record.url = url;
    await setResolverOperator(wallet, publicClient, registry, record);
    console.error('URL update confirmed.');
  }

  console.error(`Resolver cutover complete for '${version}'.`);
}

runAsScript(import.meta.url, run);
