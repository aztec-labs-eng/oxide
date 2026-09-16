import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { type FpcBeneficiaryBurn, VersionState } from '@oxide/deploy-lib/state.js';
import {
  NamePortalAbi,
  NameRegistryAbi,
  getBootstrapOwner,
  predictAccountAddress,
  readNameOf,
} from '@oxide/l1-contracts';

import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  getAbiItem,
  getAddress,
  http,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../lib/entrypoint.js';
import { requireVersionLabel } from './cli_args.js';

/**
 * Standalone (NOT a deploy step): re-sends `NamePortal.notify(owner, fpc, rollupVersion)` for every account that
 * claimed a name on the deployment env's NameRegistry, addressed to one version's ClaimFPC. The controller notifies
 * once, at registration, to the FPC of that day; a version that took a new ClaimFPC salt under the same account
 * factory needs the message again, or the wallet's sponsored rail reports the registration as pending. `notify` is
 * permissionless and repeatable, and a message already logged for the target is skipped, so the pass can run again
 * after a partial failure.
 *
 * The pass serves one account factory. A ClaimFPC derives the L1 account it sponsors from the factory it binds at
 * its one-shot configure, so it reads a message for an account of another factory as a message for an account it
 * does not serve. The pass therefore proves, for every account it is about to notify, that the factory the target
 * FPC binds derives that account, and refuses the whole pass otherwise. After a factory roll no account of the
 * earlier factory is reachable through the new FPC, and those accounts keep the FPC of the generation that
 * registered them.
 *
 * Preconditions this pass does not check, because it holds no evidence for them:
 *
 * - The rollup version does not change. An FPC of an earlier generation lives on that generation's rollup.
 * - The FPC, the portal and the services of a generation that still serves accounts stay live and funded.
 *
 *   deploy/renotify-names --deployment-env staging --version v10 --from-block <registry deploy block>
 *     [--chunk-blocks 10000] [--plan]
 */

export interface NameClaim {
  owner: string;
  nameHash: string;
}

export interface NameNotification {
  user: string;
  nameHash: string;
  l2Recipient: string;
  rollupVersion: bigint;
}

export interface RenotifyTarget {
  l2Recipient: string;
  rollupVersion: bigint;
}

const DEFAULT_CHUNK_BLOCKS = 10_000n;

/**
 * The account factory the target ClaimFPC binds, taken from the recorded burns of that beneficiary.
 *
 * Every matching burn must carry the field and they must agree. A burn recorded before the field existed is absent
 * evidence, not evidence of the current factory, so it refuses rather than assume.
 */
export function factoryOfTargetFpc(burns: readonly FpcBeneficiaryBurn[], beneficiary: string): string {
  const matches = burns.filter(b => b.beneficiary?.toLowerCase() === beneficiary.toLowerCase());
  if (matches.length === 0) {
    throw new Error(
      `no recorded FPC burn names beneficiary ${beneficiary}, so this pass cannot tell which account factory that ` +
        'ClaimFPC binds. Run 01-l1 for the version, which records the burn.',
    );
  }
  const recorded = matches.map(b => b.accountFactory);
  const missing = recorded.filter(f => f === undefined).length;
  if (missing > 0) {
    throw new Error(
      `${missing} of ${matches.length} recorded burns of ${beneficiary} carry no accountFactory, so this pass ` +
        'cannot prove which factory that ClaimFPC binds. Back the field in first.',
    );
  }
  const distinct = [...new Set(recorded.map(f => f!.toLowerCase()))];
  if (distinct.length > 1) {
    throw new Error(
      `the recorded burns of ${beneficiary} name more than one accountFactory (${distinct.join(', ')}), which is ` +
        'conflicting evidence. Reconcile the record before you notify.',
    );
  }
  return recorded[0]!;
}

/**
 * Refuse the pass unless the factory derives every account it is about to notify.
 *
 * The account holds the bootstrap key as an immutable argument, and the factory clones it at a deterministic
 * address, so the factory answers whether the account is one of its own.
 */
export async function assertOwnersOfFactory(
  publicClient: PublicClient,
  factory: Address,
  owners: readonly string[],
): Promise<void> {
  const foreign: string[] = [];
  for (const owner of owners) {
    const bootstrap = await getBootstrapOwner(publicClient, owner as Address);
    const predicted = await predictAccountAddress(publicClient, factory, bootstrap);
    if (predicted.toLowerCase() !== owner.toLowerCase()) {
      foreign.push(owner);
    }
  }
  if (foreign.length === 0) {
    return;
  }
  throw new Error(
    `${foreign.length} of ${owners.length} accounts that hold a name were not deployed by the account factory ` +
      `${factory} that the target ClaimFPC binds: ${foreign.slice(0, 5).join(', ')}` +
      `${foreign.length > 5 ? ', …' : ''}. That FPC derives a different L1 account for each of them, so a notify ` +
      'would name an account it does not serve. Those accounts keep the ClaimFPC of the generation that ' +
      'registered them; this pass cannot move them.',
  );
}

/** The claims that still need a notify to `target`: one per owner, the owner's latest claim, in first-claim order.
 *  A notification counts only when it names the same owner, name hash, recipient and rollup version. */
export function planRenotify(
  claims: readonly NameClaim[],
  notified: readonly NameNotification[],
  target: RenotifyTarget,
): NameClaim[] {
  const done = new Set(
    notified
      .filter(
        n =>
          n.l2Recipient.toLowerCase() === target.l2Recipient.toLowerCase() && n.rollupVersion === target.rollupVersion,
      )
      .map(n => `${n.user.toLowerCase()}|${n.nameHash.toLowerCase()}`),
  );
  const latest = new Map<string, NameClaim>();
  for (const claim of claims) {
    latest.set(claim.owner.toLowerCase(), claim);
  }
  return [...latest.values()].filter(c => !done.has(`${c.owner.toLowerCase()}|${c.nameHash.toLowerCase()}`));
}

async function scanChunks<T>(
  fromBlock: bigint,
  toBlock: bigint,
  chunk: bigint,
  read: (from: bigint, to: bigint) => Promise<T[]>,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = fromBlock; from <= toBlock; from += chunk) {
    const to = from + chunk - 1n < toBlock ? from + chunk - 1n : toBlock;
    out.push(...(await read(from, to)));
  }
  return out;
}

async function readClaims(
  publicClient: PublicClient,
  nameRegistry: Address,
  fromBlock: bigint,
  toBlock: bigint,
  chunk: bigint,
): Promise<NameClaim[]> {
  const event = getAbiItem({ abi: NameRegistryAbi, name: 'NameClaimed' });
  const logs = await scanChunks(fromBlock, toBlock, chunk, (from, to) =>
    publicClient.getLogs({ address: nameRegistry, event, fromBlock: from, toBlock: to }),
  );
  return logs.map(log => {
    const { owner, nameHash } = log.args;
    if (!owner || !nameHash) {
      throw new Error(`NameClaimed log ${log.transactionHash} is missing args.`);
    }
    return { owner, nameHash };
  });
}

async function readNotifications(
  publicClient: PublicClient,
  namePortal: Address,
  l2Recipient: Hex,
  fromBlock: bigint,
  toBlock: bigint,
  chunk: bigint,
): Promise<NameNotification[]> {
  const event = getAbiItem({ abi: NamePortalAbi, name: 'NameNotified' });
  const logs = await scanChunks(fromBlock, toBlock, chunk, (from, to) =>
    publicClient.getLogs({ address: namePortal, event, args: { l2Recipient }, fromBlock: from, toBlock: to }),
  );
  return logs.map(log => {
    const { user, nameHash, l2Recipient: recipient, rollupVersion } = log.args;
    if (!user || !nameHash || !recipient || rollupVersion === undefined) {
      throw new Error(`NameNotified log ${log.transactionHash} is missing args.`);
    }
    return { user, nameHash, l2Recipient: recipient, rollupVersion };
  });
}

function requireBlockFlag(argv: readonly string[], name: string): bigint {
  const raw = parseStringFlag(argv, name);
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(
      `--${name} <block number> is required: a block at or before the kept NameRegistry's deployment (0 scans ` +
        'the whole chain).',
    );
  }
  return BigInt(raw);
}

export async function run(): Promise<void> {
  const argv = process.argv;
  const deploymentEnv = parseDeploymentEnvFlag(argv);
  const version = requireVersionLabel(parseStringFlag(argv, 'version') ?? '');
  const fromBlock = requireBlockFlag(argv, 'from-block');
  const chunk = parseStringFlag(argv, 'chunk-blocks')
    ? BigInt(parseStringFlag(argv, 'chunk-blocks')!)
    : DEFAULT_CHUNK_BLOCKS;
  const plan = argv.includes('--plan');

  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const contracts = await DeploymentEnvState.forDeploymentEnv(deploymentEnv).getContracts();
  if (!contracts?.namePortal) {
    throw new Error(`deployment env '${deploymentEnv}' records no NamePortal; run the deployment-env contracts step.`);
  }
  const [chainId, l1RpcUrl, deployerKey, fpc, aztecDeployment, burns] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
    state.fpcBeneficiary(),
    state.getAztecDeployment(),
    state.getFpcBeneficiaryBurns(),
  ]);
  if (!aztecDeployment) {
    throw new Error(`no Aztec deployment recorded for '${version}'; 01-l1 records it.`);
  }
  const target = { l2Recipient: fpc, rollupVersion: BigInt(aztecDeployment.rollupVersion) };

  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const nameRegistry = getAddress(contracts.nameRegistry);
  const namePortal = getAddress(contracts.namePortal);
  const toBlock = await publicClient.getBlockNumber();

  const [claims, notified] = await Promise.all([
    readClaims(publicClient, nameRegistry, fromBlock, toBlock, chunk),
    readNotifications(publicClient, namePortal, fpc as Hex, fromBlock, toBlock, chunk),
  ]);
  const pending = planRenotify(claims, notified, target);
  console.error(
    `Scanned blocks ${fromBlock}..${toBlock}. NameRegistry ${nameRegistry}: ${claims.length} NameClaimed logs; ` +
      `NamePortal ${namePortal}: ${notified.length} NameNotified logs to ${fpc} on rollup ${target.rollupVersion}; ` +
      `${pending.length} to send.`,
  );
  if (pending.length === 0) {
    return;
  }
  await assertOwnersOfFactory(
    publicClient,
    getAddress(factoryOfTargetFpc(burns, fpc)),
    pending.map(c => c.owner),
  );
  if (plan) {
    for (const c of pending) {
      console.log(`PLAN notify ${c.owner} nameHash=${c.nameHash} -> ${fpc} rollup ${target.rollupVersion}`);
    }
    return;
  }

  const sender = privateKeyToAccount(deployerKey as Hex);
  const wallet = createWalletClient({ account: sender, chain, transport: http(l1RpcUrl) });
  for (const c of pending) {
    const live = await readNameOf(publicClient, nameRegistry, c.owner as Address);
    if (live.toLowerCase() !== c.nameHash.toLowerCase()) {
      console.error(`skip ${c.owner}: the registry names ${live}, not the scanned ${c.nameHash}. Run the pass again.`);
      continue;
    }
    const hash = await wallet.writeContract({
      address: namePortal,
      abi: NamePortalAbi,
      functionName: 'notify',
      args: [c.owner as Address, fpc as Hex, target.rollupVersion],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new Error(`NamePortal.notify(${c.owner}) tx ${hash} reverted in block ${receipt.blockNumber}.`);
    }
    console.log(`notified ${c.owner} nameHash=${c.nameHash} tx=${hash}`);
  }
}

runAsScript(import.meta.url, run);
