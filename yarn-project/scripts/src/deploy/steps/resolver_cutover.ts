import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState, ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import {
  type ResolverOperatorArg,
  readAccountMetadataRegistry,
  readResolverOperator,
  setResolverOperator,
} from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { defaultClients, readStoredManifest } from '../../lib/deployment_env_manifest.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { stageResolverGateway } from '../../lib/stage_resolver_gateway.js';
import { stageServices } from '../../lib/stage_services.js';
import type { StepOpts } from '../cli_args.js';
import { run as ensureL2Account } from '../ensure_l2_account.js';
import { chainGuard } from '../guards.js';
import { assertImplementationsBlessed, assertTupleBindings, readRecordedTuple } from './l1_verify.js';

/**
 * Brings the resolver watcher and the gateway up against this version, then re-points the deployment env's on-chain
 * resolver record at it in one write. Idempotent; the previous version's relayer keeps running.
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

  const [nameRegistry, portal, l2Broadcaster, operationExecutor, depositSubsidy] = await Promise.all([
    deploymentEnvState.getNameRegistry(),
    versionState.getPortal(),
    versionState.getL2Broadcaster(),
    versionState.getOperationExecutor(),
    versionState.getDepositSubsidy(),
  ]);
  if (!nameRegistry) {
    throw new Error('no deployment-env NameRegistry recorded — run the deployment-env deploy first.');
  }
  if (!portal) {
    throw new Error(`no Portal for '${version}' — run the 01-l1 step first.`);
  }
  if (!l2Broadcaster) {
    throw new Error(`no L2 Broadcaster for '${version}' — run the 02-l2 step first.`);
  }
  if (!operationExecutor) {
    throw new Error(`no OperationExecutor for '${version}' — run the 01-l1 step first.`);
  }

  if (plan) {
    console.log(
      `--plan: would provision the resolver L2 account, re-point the resolver record (Portal ${portal} + ` +
        `resolver L2 publishing address + CCIP URL) and (re)start the resolver watcher + elastic gateway fleet ` +
        `against version '${version}' (Broadcaster ${l2Broadcaster}). No txs, no service changes.`,
    );
    return;
  }

  // Every fact the cutover acts on is checked before the first side effect: the RPC is the deployment env's chain,
  // the version's recorded tuple is bound on chain and its implementations are blessed, and the published manifest
  // lists its portal. The account provisioning below is the first side effect.
  const [chainId, l1RpcUrl, recordOwnerKey, sipaFactory, manifestBucket] = await Promise.all([
    deploymentEnvState.chainId(),
    versionState.l1RpcUrl(),
    deploymentEnvState.resolverRecordOwnerKey(),
    versionState.sipaFactory(),
    deploymentEnvState.getDeploymentEnvManifestBucket(),
  ]);
  await chainGuard(versionState, l1RpcUrl);
  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const tuple = await readRecordedTuple(versionState);
  if (!tuple) {
    throw new Error(`no L1 tuple recorded for '${version}' — run the 01-l1 step first.`);
  }
  if (tuple.portal.toLowerCase() !== portal.toLowerCase()) {
    throw new Error(
      `'${version}' records Portal ${portal} and tuple Portal ${tuple.portal}; the record is inconsistent.`,
    );
  }
  await assertTupleBindings(publicClient, tuple);
  await assertImplementationsBlessed(publicClient, {
    sipaFactory: sipaFactory as Address,
    portal: tuple.portal as Address,
    depositSIPAImplementation: tuple.depositSIPAImplementation as Address,
    registrationSIPAImplementation: tuple.registrationSIPAImplementation as Address,
    nameRegistry: nameRegistry as Address,
    fpcCut: BigInt(profileFor(deploymentEnv).fpcFundingCut),
  });
  if (!manifestBucket) {
    throw new Error(`${deploymentEnv} has no manifest bucket handle; a cutover needs the published manifest.`);
  }
  const manifest = await readStoredManifest(defaultClients().s3, manifestBucket, `${deploymentEnv}.v4.json`);
  if (!manifest?.deployments.some(d => d.portal.toLowerCase() === tuple.portal.toLowerCase())) {
    throw new Error(
      `the published manifest does not list portal ${tuple.portal} of '${version}'; publish it first (05-manifest).`,
    );
  }
  const owner = privateKeyToAccount(recordOwnerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });
  const registry = await readAccountMetadataRegistry(publicClient, nameRegistry as Address);
  const record = await readResolverOperator(publicClient, registry, owner.address);
  if (!record.url) {
    throw new Error(`no resolver record for ${owner.address} — run the deployment-env 03-resolver-signup step first.`);
  }

  // The resolver's L2 account is the first side effect: the record below never points at a non-existent account and
  // resolver-service never has to deploy or fund anything itself.
  const l2Account = await ensureL2Account({ deploymentEnv, version, role: 'resolver' });

  // 1. The watcher and the gateway come up against this version before the record can route anything to it. The
  // svc host keeps only the deposit watcher/broadcaster (on the shared SQL store); the elastic gateway fleet serves
  // CCIP. The watcher broadcasts SIPA notes from `l2Account`, whose address the record write below publishes.
  const [aztecNodeUrl, aztecNodeApiKey] = await Promise.all([
    versionState.aztecNodeUrl(),
    deploymentEnvState.aztecNodeApiKey(),
  ]);
  console.error(
    `Starting resolver watcher for '${version}': broadcaster=${l2Broadcaster} node=${aztecNodeUrl} ` +
      `executor=${operationExecutor} depositSubsidy=${depositSubsidy ?? '(none)'}`,
  );
  await stageServices(deploymentEnvState, {
    force,
    resolver: {
      aztecNodeUrl,
      aztecNodeApiKey,
      broadcasterAddress: l2Broadcaster,
      l2AccountSecret: l2Account.secret,
      l2AccountSalt: l2Account.salt,
      operationExecutor,
      depositSubsidy,
      dataDir: `/var/lib/oxide-resolver-watcher/${version}`,
      version,
    },
  });
  await stageResolverGateway(deploymentEnvState, { force, serviceVersion: version });

  // 2. One record write moves the Portal, the L2 publishing address, the URL and the FPC beneficiary together, so no
  // reader sees a record that names the new Portal with the old URL, the old L2 address or another version's funder.
  const url = ccipGatewayUrl(await deploymentEnvState.resolverServiceUrl());
  const update = resolverRecordUpdate(record, {
    oxidePortal: portal as Address,
    l2Address: l2Account.address as Hex,
    url,
    fpcBeneficiary: tuple.fpcFunder as Address,
  });
  if (update.changed.length === 0) {
    console.error(
      `Resolver record already points at Portal ${portal}, L2 address ${l2Account.address}, ${url} and FPC funder ` +
        `${tuple.fpcFunder}.`,
    );
  } else {
    console.error(
      `Re-pointing resolver ${owner.address}: ${update.changed.map(c => `${c.field} ${c.from} -> ${c.to}`).join(', ')}`,
    );
    await setResolverOperator(wallet, publicClient, registry, update.next);
    const written = await readResolverOperator(publicClient, registry, owner.address);
    const remaining = resolverRecordUpdate(written, update.next).changed;
    if (remaining.length > 0) {
      throw new Error(
        `the resolver record read back differs from the write: ${remaining.map(c => `${c.field}=${c.from}`).join(', ')}.`,
      );
    }
    console.error('Record write confirmed and read back.');
  }
  console.error(`Resolver cutover complete for '${version}'.`);
}

export type ResolverRecordTarget = Pick<ResolverOperatorArg, 'oxidePortal' | 'l2Address' | 'url' | 'fpcBeneficiary'>;

/** The record with the target fields applied, and which fields differ from the record as read. */
export function resolverRecordUpdate(
  record: ResolverOperatorArg,
  target: ResolverRecordTarget,
): { next: ResolverOperatorArg; changed: { field: string; from: string; to: string }[] } {
  const changed: { field: string; from: string; to: string }[] = [];
  for (const field of ['oxidePortal', 'l2Address', 'url', 'fpcBeneficiary'] as const) {
    const from = record[field];
    const to = target[field];
    const equal = field === 'url' ? from === to : from.toLowerCase() === to.toLowerCase();
    if (!equal) {
      changed.push({ field, from, to });
    }
  }
  return { next: { ...record, ...target }, changed };
}

runAsScript(import.meta.url, run);
