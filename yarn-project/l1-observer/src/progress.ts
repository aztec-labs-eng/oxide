import { type Address, type PublicClient, getAddress, parseAbi } from 'viem';

import type { DeploymentManifest } from './deployment_manifest.js';
import type { EventStateStore, L1EventStats, ProvenCheckpoint } from './l1_events.js';

const PORTAL_ROLLUP_ABI = parseAbi(['function ROLLUP() view returns (address)']);
const ROLLUP_ABI = parseAbi(['function getProvenCheckpointNumber() view returns (uint256)']);

export interface ProgressResult {
  state: L1EventStats;
  provenAgeSeconds: number;
  fpcUnfundedAgeSeconds: number;
}

export async function updateProgress(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  store: EventStateStore;
  state: L1EventStats;
  nowSeconds: bigint;
  fpcBountyOffered: boolean;
}): Promise<ProgressResult> {
  const { state, nowSeconds } = args;
  const provenCheckpoints = advanceCheckpoints(state.provenCheckpoints, await readProven(args), nowSeconds);
  const funded = (state.protocolEvents?.['fpc_funded'] ?? 0) > 0;
  const fpcLastFundedAt = funded || state.fpcLastFundedAt === undefined ? nowSeconds : state.fpcLastFundedAt;
  const next = { ...state, provenCheckpoints, fpcLastFundedAt };
  if (
    JSON.stringify(provenCheckpoints, bigintJson) !== JSON.stringify(state.provenCheckpoints, bigintJson) ||
    fpcLastFundedAt !== state.fpcLastFundedAt
  ) {
    await args.store.save(next);
  }
  const provenAge = provenCheckpoints.reduce(
    (oldest, checkpoint) => max(oldest, nowSeconds - checkpoint.changedAt),
    0n,
  );
  return {
    state: next,
    provenAgeSeconds: Number(provenAge),
    fpcUnfundedAgeSeconds: args.fpcBountyOffered ? Number(nowSeconds - fpcLastFundedAt) : 0,
  };
}

async function readProven(args: { client: PublicClient; manifest: DeploymentManifest }): Promise<Map<Address, bigint>> {
  const rollups = await Promise.all(
    args.manifest.deployments.map(async deployment =>
      getAddress(
        await args.client.readContract({ address: deployment.portal, abi: PORTAL_ROLLUP_ABI, functionName: 'ROLLUP' }),
      ),
    ),
  );
  const distinct = [...new Set(rollups)];
  const proven = await Promise.all(
    distinct.map(rollup =>
      args.client.readContract({ address: rollup, abi: ROLLUP_ABI, functionName: 'getProvenCheckpointNumber' }),
    ),
  );
  return new Map(distinct.map((rollup, index) => [rollup, proven[index]]));
}

function advanceCheckpoints(
  previous: readonly ProvenCheckpoint[],
  current: Map<Address, bigint>,
  nowSeconds: bigint,
): ProvenCheckpoint[] {
  return [...current].map(([rollup, number]) => {
    const known = previous.find(checkpoint => checkpoint.rollup === rollup);
    return known && known.number === number ? known : { rollup, number, changedAt: nowSeconds };
  });
}

function bigintJson(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
