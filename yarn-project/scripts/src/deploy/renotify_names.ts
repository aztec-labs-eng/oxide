import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { NamePortalAbi, NameRegistryAbi, readNameOf } from '@oxide/l1-contracts';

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
 * once, at registration, to the FPC of that day; a version whose ClaimFPC salt rolled (a preserved registry under
 * `--roll-account-factory`) needs the message again, or the wallet's sponsored rail reports the registration as
 * pending. `notify` is permissionless and repeatable, and a message already logged for the target is skipped, so
 * the pass can run again after a partial failure.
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
  const [chainId, l1RpcUrl, deployerKey, fpc, aztecDeployment] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
    state.fpcBeneficiary(),
    state.getAztecDeployment(),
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
