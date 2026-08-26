import { createEthereumChain } from '@aztec/ethereum/chain';

import { signingAccount, signingAddress } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState, ccipGatewayUrl } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';
import {
  readResolver,
  updateResolverDepositPool,
  updateResolverL2Address,
  updateResolverUrl,
} from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';

import { runAsScript } from '../../lib/entrypoint.js';
import { readPublishedManifestDocuments, releaseNetworkForTier, versionIdForVersion } from '../../lib/env_manifest.js';
import { smokeResolverGateway } from '../../lib/stage_resolver_gateway.js';
import { resolverDataDir, stageServices } from '../../lib/stage_services.js';
import type { StepOpts } from '../cli_args.js';
import { run as ensureL2Account } from '../ensure_l2_account.js';
import { resolveAztecDeployment } from '../resolve_aztec_deployment.js';

function requireMatch(label: string, published: string, actual: string, caseInsensitive = false): void {
  const matches = caseInsensitive ? published.toLowerCase() === actual.toLowerCase() : published === actual;
  if (!matches) {
    throw new Error(`published deployment ${label}=${published}, but operational state has ${actual}; republish first`);
  }
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  if (opts?.force ?? process.argv.includes('--force')) {
    throw new Error(
      '`cutover --force` is gone — it rebuilt images, which is `oxide resolver apply`. Run that instead.',
    );
  }
  const resolverState = ResolverState.forEnv(env);
  const versionState = ProtocolVersionState.forEnv(env, version);
  const deploymentId = await versionState.getParam('published-manifest-deployment');
  if (!deploymentId) {
    throw new Error(
      `no published deployment for '${version}' — run \`oxide env publish --env ${env} --version ${version}\`.`,
    );
  }

  const [registry, pool, l2SipaBroadcaster, manifestBucket] = await Promise.all([
    resolverState.getAccountRegistry(),
    versionState.getPool(),
    resolverState.getSipaBroadcaster(),
    resolverState.envManifestBucket(),
  ]);
  if (!registry) {
    throw new Error('no app AccountRegistry recorded — run `oxide resolver contracts` first.');
  }
  if (!pool) {
    throw new Error(`no Pool for '${version}' — run the portal-contracts step first.`);
  }
  if (!l2SipaBroadcaster) {
    throw new Error(`no SIPABroadcaster for '${env}' — run \`oxide resolver apply --only sipa-broadcaster\` first.`);
  }
  const versionId = versionIdForVersion(version);
  const { deployment } = await readPublishedManifestDocuments({
    bucket: manifestBucket,
    region: resolverState.config.region,
    environmentId: env,
    deploymentId,
    releaseNetwork: releaseNetworkForTier(environmentFor(env).tier),
    versionId,
  });
  requireMatch('resolver.accountRegistry', deployment.resolver.accountRegistry, registry, true);
  requireMatch('resolver.sipaBroadcaster', deployment.resolver.sipaBroadcaster, l2SipaBroadcaster, true);
  requireMatch('l1Contracts.pool', deployment.l1Contracts.pool, pool, true);

  if (plan) {
    console.log(
      `--plan: would provision the resolver L2 account, restage the resolver watcher against version ` +
        `'${version}' (SIPABroadcaster ${deployment.resolver.sipaBroadcaster}), smoke the gateway, then ` +
        `re-point the resolver record for deployment ${deploymentId} (pool ${deployment.l1Contracts.pool} + ` +
        `resolver L2 publishing address + CCIP URL). ` +
        `No image build, no Terraform, ` +
        `no txs, no service changes.`,
    );
    return;
  }

  // 1. Provision the resolver's L2 account so the record below never points at a non-existent
  // account and resolver-service never has to deploy or fund anything itself.
  const l2Account = await ensureL2Account({ env, version, role: 'resolver' });

  const [chainId, l1RpcUrl, owner, resolverBaseUrl] = await Promise.all([
    resolverState.chainId(),
    resolverState.l1RpcUrl(),
    signingAccount(resolverState, 'resolver-record-owner', () => resolverState.resolverRecordOwnerKey()),
    resolverState.resolverServiceUrl(),
  ]);
  requireMatch('chainId', deployment.chainId, chainId);
  const gatewayUrl = ccipGatewayUrl(resolverBaseUrl);
  requireMatch('resolver.gatewayUrl', deployment.resolver.gatewayUrl, gatewayUrl);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });

  const rpcChainId = await publicClient.getChainId();
  requireMatch('chainId', deployment.chainId, String(rpcChainId));

  const record = await readResolver(publicClient, deployment.resolver.accountRegistry as Address, owner.address);
  if (!record.url) {
    throw new Error(
      `no resolver record for ${owner.address} — run \`oxide resolver apply --only resolver-record\` first.`,
    );
  }

  const aztecNodeUrl = await versionState.aztecNodeUrl();
  const aztecDeployment = await resolveAztecDeployment(aztecNodeUrl);
  requireMatch('chainId', deployment.chainId, aztecDeployment.chainId);
  requireMatch('registry', deployment.registry, aztecDeployment.registry, true);
  requireMatch('rollupVersion', deployment.rollupVersion, aztecDeployment.rollupVersion);
  const staged = await resolverState.getStagedServices();
  if (!staged) {
    throw new Error('no staged services recorded — run `oxide resolver apply` for this env first.');
  }

  // 2. Restage the watcher onto this version BEFORE any record write: the watcher's cursor starts at
  // stage time, so a deposit routed to the new pool ahead of this point would never be scanned. The svc
  // host keeps only the deposit watcher/broadcaster (on the shared SQL store); it broadcasts SIPA notes
  // from `l2Account`, whose address the record write below publishes to note recipients.
  console.error(
    `Starting resolver watcher for '${version}': sipaBroadcaster=${deployment.resolver.sipaBroadcaster} ` +
      `node=${aztecNodeUrl}`,
  );
  await stageServices(resolverState, staged, {
    stageAccount: false,
    resolver: {
      aztecNodeUrl,
      sipaBroadcasterAddress: deployment.resolver.sipaBroadcaster,
      l2AccountSecret: l2Account.secret,
      l2AccountSalt: l2Account.salt,
      dataDir: resolverDataDir(version),
      version,
    },
  });

  // 3. Prove the gateway serves before the record can route anything at this version.
  await smokeResolverGateway(resolverState);

  // 4. Persist intent before the first record mutation. If any record or SSM write fails, teardown
  // treats this deployment as live until a retry finishes the cutover or a deliberate environment
  // destroy quiesces it. This closes the crash window between the on-chain flip and live markers.
  await resolverState.writePendingCutover({ version, deploymentId });

  // 5. The record writes, together and last, pool first only after the watcher above is live: a record
  // naming a pool no watcher scans strands deposits, and on prod an unsequenced flip can hand one SIPA
  // to two senders. Each write is idempotent, and rerunning the cutover on the prior version is the
  // rollback. The URL is env-scoped, so past the first cutover that write is usually a re-assert.
  const publishedPool = deployment.l1Contracts.pool;
  if (record.depositPool.toLowerCase() === publishedPool.toLowerCase()) {
    console.error(`Resolver record already points at pool ${publishedPool}.`);
  } else {
    console.error(`Re-pointing resolver ${owner.address} deposit pool ${record.depositPool} -> ${publishedPool}`);
    await updateResolverDepositPool(
      wallet,
      publicClient,
      deployment.resolver.accountRegistry as Address,
      publishedPool as Address,
    );
    console.error('Re-point confirmed.');
  }

  if (record.l2Address.toLowerCase() === l2Account.address.toLowerCase()) {
    console.error(`Resolver record already points at L2 address ${l2Account.address}.`);
  } else {
    console.error(`Setting resolver ${owner.address} L2 address ${record.l2Address} -> ${l2Account.address}`);
    await updateResolverL2Address(
      wallet,
      publicClient,
      deployment.resolver.accountRegistry as Address,
      l2Account.address as Hex,
    );
    console.error('L2 address update confirmed.');
  }

  if (record.url === gatewayUrl) {
    console.error(`Resolver record already points at ${gatewayUrl}.`);
  } else {
    console.error(`Setting resolver ${owner.address} URL ${record.url} -> ${gatewayUrl}`);
    await updateResolverUrl(wallet, publicClient, deployment.resolver.accountRegistry as Address, gatewayUrl);
    console.error('URL update confirmed.');
  }

  // Only a fully completed on-chain flip becomes operational liveness. Keep the legacy version marker
  // for watcher restaging and record the exact immutable deployment so two applies of one release are distinct.
  await Promise.all([resolverState.writeLiveVersion(version), resolverState.writeLiveDeploymentId(deploymentId)]);
  await resolverState.deletePendingCutover();
  console.error(`Resolver cutover complete for '${version}' (${deploymentId}).`);
}

export function preconditions(opts: StepOpts): Precondition[] {
  const resolverState = ResolverState.forEnv(opts.env);
  const versionState = ProtocolVersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'deployment-published',
      producedBy: 'env:publish-deployment',
      check: async () =>
        (await versionState.getParam('published-manifest-deployment'))
          ? undefined
          : `no published deployment for '${opts.version}' — run the environment publication step first.`,
    },
    {
      name: 'account-registry-recorded',
      producedBy: 'resolver:contracts',
      check: async () =>
        (await resolverState.getAccountRegistry())
          ? undefined
          : 'no AccountRegistry recorded — run `oxide resolver contracts` first.',
    },
    {
      name: 'pool-recorded',
      producedBy: 'protocol:portal-contracts',
      check: async () =>
        (await versionState.getPool())
          ? undefined
          : `no Pool for '${opts.version}' — run the portal-contracts step first.`,
    },
    {
      name: 'sipa-broadcaster-recorded',
      // The graph node that runs the sipa-broadcaster step; the step name itself resolves to nothing in
      // `env apply`'s selection, which would false-block a fresh full apply.
      producedBy: 'resolver:apply',
      check: async () =>
        (await resolverState.getSipaBroadcaster())
          ? undefined
          : `no SIPABroadcaster for '${opts.env}' — run the sipa-broadcaster step first.`,
    },
    {
      name: 'services-staged',
      producedBy: 'resolver:apply',
      check: async () =>
        (await resolverState.getStagedServices())
          ? undefined
          : 'no staged services recorded — run `oxide resolver apply` for this env first.',
    },
    {
      name: 'resolver-signed-up',
      producedBy: 'resolver:apply',
      check: async () => {
        const [registry, chainId, l1RpcUrl] = await Promise.all([
          resolverState.getAccountRegistry(),
          resolverState.chainId(),
          resolverState.l1RpcUrl(),
        ]);
        if (!registry) {
          return undefined;
        }
        const owner = await signingAddress(resolverState, 'resolver-record-owner', () =>
          resolverState.resolverRecordOwnerKey(),
        );
        const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
        const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
        const record = await readResolver(publicClient, registry as Address, owner as Address);
        return record.url ? undefined : `no resolver record for ${owner} — run the resolver-record step first.`;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
