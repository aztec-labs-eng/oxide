import { createEthereumChain } from '@aztec/ethereum/chain';

import { signingAccount, signingAddress } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState, ccipGatewayUrl } from '@oxide/deploy-lib/resolver_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import {
  readResolver,
  updateResolverDepositPool,
  updateResolverL2Address,
  updateResolverUrl,
} from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';

import { runAsScript } from '../../lib/entrypoint.js';
import { smokeResolverGateway } from '../../lib/stage_resolver_gateway.js';
import { resolverDataDir, stageServices } from '../../lib/stage_services.js';
import type { StepOpts } from '../cli_args.js';
import { run as ensureL2Account } from '../ensure_l2_account.js';

/**
 * Re-points the env's on-chain resolver record at this version and restarts resolver-service
 * against its SIPABroadcaster. Idempotent; the previous version's relayer and services keep running.
 *
 *   --env dev --version v4 [--plan]
 *
 * It builds nothing and applies no Terraform: the images and the host are `resolver apply`'s, and this
 * step restages them with one version's config. Rolling back is the same command on the prior version.
 *
 * The record writes sign with `resolver-record-owner`, whose key policy admits the CI deploy role and a
 * dedicated human signer role — not the operator's Identity Center session, which is what hand-runs use. So
 * this step reaches `kms:Sign` denied from a laptop and has never completed on any environment.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  // Refused rather than ignored: a flag that silently does nothing is how an operator ends up
  // believing the cutover shipped new code.
  if (opts?.force ?? process.argv.includes('--force')) {
    throw new Error(
      '`cutover --force` is gone — it rebuilt images, which is `oxide resolver apply`. Run that instead.',
    );
  }
  const resolverState = ResolverState.forEnv(env);
  const versionState = VersionState.forEnv(env, version);

  const [registry, pool, l2SipaBroadcaster] = await Promise.all([
    resolverState.getAccountRegistry(),
    versionState.getPool(),
    resolverState.getSipaBroadcaster(),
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

  if (plan) {
    console.log(
      `--plan: would provision the resolver L2 account, re-point the resolver record (pool ${pool} + ` +
        `resolver L2 publishing address + CCIP URL), restage the resolver watcher against version ` +
        `'${version}' (SIPABroadcaster ${l2SipaBroadcaster}) and record it as live. No image build, no ` +
        `Terraform, no txs, no service changes.`,
    );
    return;
  }

  // 1. Provision the resolver's L2 account so the record below never points at a non-existent
  // account and resolver-service never has to deploy or fund anything itself.
  const l2Account = await ensureL2Account({ env, version, role: 'resolver' });

  // 2. Re-point the resolver record's deposit pool and L2 publishing account (both idempotent).
  const [chainId, l1RpcUrl, owner] = await Promise.all([
    resolverState.chainId(),
    resolverState.l1RpcUrl(),
    signingAccount(resolverState, 'resolver-record-owner', () => resolverState.resolverRecordOwnerKey()),
  ]);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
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
  // The two halves are split: the svc host keeps only the deposit watcher/broadcaster (on the shared SQL
  // store) and the elastic gateway fleet serves CCIP.
  const aztecNodeUrl = await versionState.aztecNodeUrl();

  // A restage, not an apply. `infra/resolver/services` is `resolver apply`'s, and its image tag is (env,
  // commit): re-applying here either changes nothing or swaps the gateway's image under a go-live.
  const staged = await resolverState.getStagedServices();
  if (!staged) {
    throw new Error('no staged services recorded — run `oxide resolver apply` for this env first.');
  }

  console.error(
    `Starting resolver watcher for '${version}': sipaBroadcaster=${l2SipaBroadcaster} node=${aztecNodeUrl}`,
  );
  await stageServices(resolverState, staged, {
    // account-service takes no version input, so a cutover leaves it alone rather than restarting a
    // public service for a config that did not change.
    stageAccount: false,
    resolver: {
      aztecNodeUrl,
      sipaBroadcasterAddress: l2SipaBroadcaster,
      l2AccountSecret: l2Account.secret,
      l2AccountSalt: l2Account.salt,
      dataDir: resolverDataDir(version),
      version,
    },
  });

  // Recorded here, before the URL flip: this is what the watcher is staged against, and it is what a
  // later `oxide resolver apply` re-run has to reproduce. A cutover that dies after this point leaves
  // the record pointing at the version actually running on the host.
  await resolverState.writeLiveVersion(version);

  // 4. Gateway health, after the watcher: until the watcher has seeded its scan cursor the gateway refuses to hand out
  // SIPAs, since a resolution predating the cursor could receive a deposit nothing ever scans for.
  await smokeResolverGateway(resolverState);

  // 5. Point the resolver record at whichever gateway the env's infra currently publishes.
  //    Idempotent, and it is this write that performs (or rolls back) the cutover: on prod an unsequenced flip
  //    can hand one SIPA to two senders, which is why steps 3 and 4 above must both be live first.
  const url = ccipGatewayUrl(await resolverState.resolverServiceUrl());
  if (record.url === url) {
    console.error(`Resolver record already points at ${url}.`);
  } else {
    console.error(`Setting resolver ${owner.address} URL ${record.url} -> ${url}`);
    await updateResolverUrl(wallet, publicClient, registry as Address, url);
    console.error('URL update confirmed.');
  }

  console.error(`Resolver cutover complete for '${version}'.`);
}

/**
 * Everything the flip reads, checked before the L2 account is provisioned. Each was already checked inline,
 * but three of them only after that provisioning write — so a missing handle cost an account and a fee.
 */
export function preconditions(opts: StepOpts): Precondition[] {
  const resolverState = ResolverState.forEnv(opts.env);
  const versionState = VersionState.forEnv(opts.env, opts.version!);
  return [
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
      producedBy: 'portal-contracts',
      check: async () =>
        (await versionState.getPool())
          ? undefined
          : `no Pool for '${opts.version}' — run the portal-contracts step first.`,
    },
    {
      name: 'sipa-broadcaster-recorded',
      producedBy: 'sipa-broadcaster',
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
          return undefined; // account-registry-recorded already says so.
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
