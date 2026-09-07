import { retryUntil } from '@aztec/foundation/retry';

import { afterEach, describe, expect, it } from '@jest/globals';

import type { RelayerMode } from '../cli/config.js';
import { type CountingNodeServer, startCountingNodeServer } from './node_server.js';
import { type BootedRelayer, bootRelayer } from './relayer_boot.js';
import { SimulatedChain } from './simulated_chain.js';

const STOP_DEADLINE_MS = 15_000;

interface BootCase {
  modes: RelayerMode[];
  historicalCount: number;
  started: (relayer: BootedRelayer, node: CountingNodeServer) => boolean;
}

const nodeCalls = (node: CountingNodeServer, method: string) =>
  node.calls.filter(call => call.method === method).length;
const depositsPolled = (node: CountingNodeServer) => nodeCalls(node, 'getPublicLogsByTags') >= 1;
const streamsPolled = (node: CountingNodeServer, processors: number) => nodeCalls(node, 'getChainTips') >= processors;
const fpcSimulated = (relayer: BootedRelayer) => relayer.l1.contractCalls.some(call => call.endsWith(':execute'));
const portalsRead = (relayer: BootedRelayer) =>
  [...new Set(relayer.l1.contractCalls.filter(call => call.endsWith(':POOL')).map(call => call.split(':')[0]))].sort();
const everyPortalRead = (relayer: BootedRelayer) =>
  JSON.stringify(portalsRead(relayer)) === JSON.stringify([...relayer.portals].sort());

describe('bootRelayer', () => {
  let node: CountingNodeServer | undefined;
  let relayer: BootedRelayer | undefined;

  const otelBefore = process.env.OTEL_SDK_DISABLED;
  const keyBefore = process.env.OXIDE_DIAGNOSTICS_RELAYER_KEY;

  afterEach(async () => {
    await relayer?.stop();
    await node?.stop();
    relayer = undefined;
    node = undefined;
  });

  const cases: BootCase[] = [
    { modes: ['deposits'], historicalCount: 0, started: (_, node) => depositsPolled(node) },
    { modes: ['l1-operations'], historicalCount: 0, started: (_, node) => depositsPolled(node) },
    {
      modes: ['withdrawals'],
      historicalCount: 0,
      started: (relayer, node) => everyPortalRead(relayer) && streamsPolled(node, 1),
    },
    {
      modes: ['withdrawals'],
      historicalCount: 2,
      started: (relayer, node) => everyPortalRead(relayer) && streamsPolled(node, 3),
    },
    { modes: ['fpc-funding'], historicalCount: 0, started: relayer => fpcSimulated(relayer) },
    {
      modes: ['deposits', 'withdrawals', 'l1-operations', 'fpc-funding'],
      historicalCount: 1,
      started: (relayer, node) =>
        depositsPolled(node) && everyPortalRead(relayer) && streamsPolled(node, 2) && fpcSimulated(relayer),
    },
  ];

  for (const { modes, historicalCount, started } of cases) {
    it(`boots modes=${modes.join(',')} historical=${historicalCount} against the doubles and stops in time`, async () => {
      const chain = await SimulatedChain.create();
      await chain.advance(3);
      node = await startCountingNodeServer(chain);
      relayer = await bootRelayer({
        modes,
        historicalCount,
        aztecNodeUrl: node.url,
        depositPollIntervalMs: 1_000,
        l1OperationsPollIntervalMs: 1_000,
        fpcFundingPollIntervalMs: 1_000,
      });

      const booted = relayer;
      const server = node;
      await retryUntil(
        () => booted.failure() !== undefined || started(booted, server) || undefined,
        'mode started',
        30,
        0.2,
      );
      const startedAt = Date.now();
      await relayer.stop();
      relayer = undefined;
      expect(Date.now() - startedAt).toBeLessThan(STOP_DEADLINE_MS);
      expect(booted.failure()).toBeUndefined();
      expect(booted.l1.unknownCalls).toEqual([]);
      expect(node.calls[0].method).toBe('getNodeInfo');
      expect(process.env.OXIDE_DIAGNOSTICS_RELAYER_KEY).toBe(keyBefore);
      expect(process.env.OTEL_SDK_DISABLED).toBe(otelBefore);
    }, 60_000);
  }
});
