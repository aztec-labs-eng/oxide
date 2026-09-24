import { type Address, type PublicClient, erc20Abi, parseAbi, parseAbiItem } from 'viem';

import type { DeploymentManifest } from './deployment_manifest.js';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const PORTAL_STATUS_ABI = parseAbi(['function $frozen() view returns (bool)']);
const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

export const FLOW_WINDOW_BLOCKS = 300n;

export interface WatchedPortal {
  portal: Address;
  label: string;
  depositSubsidy?: Address;
  withdrawalSubsidy?: Address;
}

export interface PortalWatch {
  portal: Address;
  label: string;
  balance: bigint;
  frozen: boolean;
  netOutflow: bigint;
  depositSubsidyBalance?: bigint;
  withdrawalSubsidyBalance?: bigint;
}

export interface PortalWatchResult {
  blockNumber: bigint;
  blockTimestamp: bigint;
  portals: PortalWatch[];
}

export function watchedPortals(manifest: DeploymentManifest, remembered: readonly WatchedPortal[]): WatchedPortal[] {
  const current: WatchedPortal[] = manifest.deployments.map(deployment => ({
    portal: deployment.portal,
    label: deployment.label,
    ...(deployment.depositSubsidy !== ZERO_ADDRESS ? { depositSubsidy: deployment.depositSubsidy } : {}),
    ...(deployment.withdrawalSubsidy !== ZERO_ADDRESS ? { withdrawalSubsidy: deployment.withdrawalSubsidy } : {}),
  }));
  const listed = new Set(current.map(entry => entry.portal.toLowerCase()));
  const retired = remembered
    .filter(entry => !listed.has(entry.portal.toLowerCase()))
    .map(({ portal, label }) => ({ portal, label }));
  return [...current, ...retired];
}

export async function readPortalWatch(args: {
  client: PublicClient;
  token: Address;
  portals: readonly WatchedPortal[];
}): Promise<PortalWatchResult> {
  const head = await args.client.getBlock({ blockTag: 'latest' });
  if (head.number === null) {
    throw new Error('latest L1 block has no number');
  }
  const portals = await Promise.all(
    args.portals.map(watched =>
      readPortal({ client: args.client, token: args.token, blockNumber: head.number! }, watched),
    ),
  );
  return { blockNumber: head.number, blockTimestamp: head.timestamp, portals };
}

interface ReadContext {
  client: PublicClient;
  token: Address;
  blockNumber: bigint;
}

async function readPortal(context: ReadContext, watched: WatchedPortal): Promise<PortalWatch> {
  const { client, blockNumber } = context;
  const [balance, frozen, netOutflow, depositSubsidyBalance, withdrawalSubsidyBalance] = await Promise.all([
    balanceOf(context, watched.portal),
    client.readContract({ address: watched.portal, abi: PORTAL_STATUS_ABI, functionName: '$frozen', blockNumber }),
    readNetOutflow(context, watched.portal),
    watched.depositSubsidy ? balanceOf(context, watched.depositSubsidy) : undefined,
    watched.withdrawalSubsidy ? balanceOf(context, watched.withdrawalSubsidy) : undefined,
  ]);
  return {
    portal: watched.portal,
    label: watched.label,
    balance,
    frozen,
    netOutflow,
    ...(depositSubsidyBalance !== undefined ? { depositSubsidyBalance } : {}),
    ...(withdrawalSubsidyBalance !== undefined ? { withdrawalSubsidyBalance } : {}),
  };
}

function balanceOf(context: ReadContext, holder: Address): Promise<bigint> {
  return context.client.readContract({
    address: context.token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [holder],
    blockNumber: context.blockNumber,
  });
}

async function readNetOutflow(context: ReadContext, portal: Address): Promise<bigint> {
  const { client, token, blockNumber } = context;
  const fromBlock = blockNumber >= FLOW_WINDOW_BLOCKS ? blockNumber - FLOW_WINDOW_BLOCKS + 1n : 0n;
  const range = { address: token, event: TRANSFER_EVENT, fromBlock, toBlock: blockNumber } as const;
  const [outgoing, incoming] = await Promise.all([
    client.getLogs({ ...range, args: { from: portal } }),
    client.getLogs({ ...range, args: { to: portal } }),
  ]);
  return sum(outgoing.map(log => log.args.value ?? 0n)) - sum(incoming.map(log => log.args.value ?? 0n));
}

function sum(values: bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}
