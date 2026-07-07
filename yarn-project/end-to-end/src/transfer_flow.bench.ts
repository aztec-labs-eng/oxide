// Benchmark of the regular oxide-token transfer flow (`l2Ops.submit`), built to answer three
// questions against one shared environment:
//   1. How does cost grow as the sender's balance fragments into more notes (UTXO degradation)?
//   2. Where does the time go — PXE sync, witness generation, node round trips, inclusion wait?
//   3. How does node latency amplify all of the above (per-round-trip artificial delay)?
//
// The wallet's PXE and the oxide-client flow are pointed at an `InstrumentedNodeClient` — the
// production JSON-RPC client (with its call batching) talking to the in-process node over real
// HTTP — so RPC-call and round-trip counts match what a testnet deployment would produce.
//
// Per (latency, fragmentation-level k) cycle: alice sends k transfers of NOTE_AMOUNT to bob
// (fragmenting bob's balance into k notes), then bob sweeps k*NOTE_AMOUNT back in a single
// transfer that must spend all k notes. The sweep series is the degradation curve; the fragment
// series doubles as a constant-note-count control. Both parties share one PXE, so received-note
// validation cost lands in whichever measured submit syncs first — totals are complete, but that
// slice is not attributable to a single party.
//
// Not part of `test:e2e` / CI (`.bench.ts`, not `.test.ts`). Run on demand with
//   yarn workspace @oxide/end-to-end run test:bench
// Knobs: BENCH_FRAGMENTATION_LEVELS=1,2,4,8  BENCH_LATENCIES_MS=0,50  BENCH_BATCH_WINDOW_MS=0
//        BENCH_OUTPUT=bench-out/transfer_flow_bench.json
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { Timer } from '@aztec/foundation/timer';
import type { SimulationStats } from '@aztec/stdlib/tx';

import * as l2Ops from '@oxide/oxide-client/l2_operations.js';

import { jest } from '@jest/globals';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { InstrumentedNodeClient, type SectionRpcStats } from './test_utils/instrumented_node_client.js';
import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 3_600_000;

function envNumberList(name: string, fallback: string): number[] {
  const values = (process.env[name] ?? fallback)
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => Number.isFinite(n) && n >= 0);
  if (values.length === 0) {
    throw new Error(`${name} parsed to an empty list`);
  }
  return values;
}

/** Number of notes bob's balance is fragmented into before each measured sweep. */
const FRAGMENTATION_LEVELS = envNumberList('BENCH_FRAGMENTATION_LEVELS', '1,2,4,8').filter(k => k >= 1);
/** Artificial per-round-trip latencies to repeat the whole curve under. */
const LATENCIES_MS = envNumberList('BENCH_LATENCIES_MS', '0,50');
const BATCH_WINDOW_MS = envNumberList('BENCH_BATCH_WINDOW_MS', '0')[0];
const OUTPUT_PATH = path.resolve(process.env.BENCH_OUTPUT ?? 'bench-out/transfer_flow_bench.json');

const NOTE_AMOUNT = 100n;
const DEPOSIT_AMOUNT = NOTE_AMOUNT * BigInt(Math.max(...FRAGMENTATION_LEVELS));

interface DataPoint {
  section: string;
  phase: 'fragment' | 'sweep';
  latencyMs: number;
  notesSpent: number;
  depositsClaimed: number;
  /** Whole `l2Ops.submit`: simulate + hydrate/sign + prove + send + wait for inclusion. */
  wallMs: number;
  /** From `sendTx` going out to the last receipt poll answering — chain time, not client work. */
  inclusionMs: number;
  /** `wallMs - inclusionMs`: simulation, witness hydration, TEE signing, proving. */
  clientMs: number;
  /** PXE-reported timings for the simulation pass. */
  simTotalMs?: number;
  simSyncMs?: number;
  simWitgenMs?: number;
  /** PXE-side node-call accounting (logical round trips, pre-batching). */
  pxeNodeCalls?: number;
  pxeNodeRoundTrips?: number;
  pxeNodeBlockingMs?: number;
  /** Transport-level traffic for the whole submit (HTTP round trips, post-batching). */
  rpc: SectionRpcStats;
  /** Portion of `rpc.rpcCalls` that was receipt polling during the inclusion wait. */
  pollCalls: number;
}

function summarizeSimStats(stats: SimulationStats | undefined): Partial<DataPoint> {
  if (!stats) {
    return {};
  }
  const perMethod = Object.values(stats.nodeRPCCalls.perMethod);
  return {
    simTotalMs: stats.timings.total,
    simSyncMs: stats.timings.sync,
    simWitgenMs: stats.timings.perFunction.reduce((acc, f) => acc + f.time, 0),
    pxeNodeCalls: perMethod.reduce((acc, m) => acc + m.times.length, 0),
    pxeNodeRoundTrips: stats.nodeRPCCalls.roundTrips.roundTrips,
    pxeNodeBlockingMs: stats.nodeRPCCalls.roundTrips.totalBlockingTime,
  };
}

function topEntries(counts: Record<string, number>, n: number): string {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([key, count]) => `${key}×${count}`)
    .join(' ');
}

/** Sum oracle timings across all simulated functions: `oracleName -> { calls, totalMs }`. */
function aggregateOracles(stats: SimulationStats | undefined): Record<string, { calls: number; totalMs: number }> {
  const oracles: Record<string, { calls: number; totalMs: number }> = {};
  for (const fn of stats?.timings.perFunction ?? []) {
    for (const [name, { times }] of Object.entries(fn.oracles ?? {})) {
      const entry = (oracles[name] ??= { calls: 0, totalMs: 0 });
      entry.calls += times.length;
      entry.totalMs += times.reduce((a, b) => a + b, 0);
    }
  }
  return oracles;
}

function formatTable(points: DataPoint[]): string {
  const headers = [
    'section',
    'rtt',
    'notes',
    'deps',
    'wall',
    'client',
    'sim',
    'sync',
    'witgen',
    'pxeRT',
    'blk',
    'http',
    'rpc',
    'poll',
    'inj',
    'incl',
  ];
  const ms = (v?: number) => (v === undefined ? '-' : `${Math.round(v)}`);
  const rows = points.map(p => [
    p.section,
    `${p.latencyMs}`,
    `${p.notesSpent}`,
    `${p.depositsClaimed}`,
    ms(p.wallMs),
    ms(p.clientMs),
    ms(p.simTotalMs),
    ms(p.simSyncMs),
    ms(p.simWitgenMs),
    ms(p.pxeNodeRoundTrips),
    ms(p.pxeNodeBlockingMs),
    `${p.rpc.roundTrips}`,
    `${p.rpc.rpcCalls}`,
    `${p.pollCalls}`,
    ms(p.rpc.injectedLatencyMs),
    ms(p.inclusionMs),
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join('  ');
  return [line(headers), ...rows.map(line)].join('\n');
}

describe('transfer flow benchmark', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let rpcServer: AztecNodeRpcServer | undefined;
  let bench: InstrumentedNodeClient;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // Transfers never need epoch proofs, so skip the prover node.
    rollupSetup = await RollupSetup.create({ setupOptions: { startProverNode: false } });
    // `RollupSetup.create` disables the watcher's fake proving because withdrawal tests need a real
    // prover to drive the outbox. This benchmark sends many transfers between the same two parties,
    // and the PXE only finalizes sender tagging indexes once the tx's block is proven — without a
    // moving proven tip the 20-index unfinalized window overflows. Fake proving keeps it moving.
    rollupSetup.context.watcher.setIsMarkingAsProven(true);
    [alice, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    logger.info(`Depositing ${DEPOSIT_AMOUNT} to alice`);
    const messageSecret = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, event!.leafIndex);

    // From here on, all node traffic — the PXE's and oxide-client's — goes through the
    // instrumented production JSON-RPC client against the in-process node.
    rpcServer = await startAztecNodeRpcServer(rollupSetup);
    bench = new InstrumentedNodeClient(rpcServer.url, BATCH_WINDOW_MS);
    rollupSetup.context.wallet.updateNode(bench.node);
  }, TIMEOUT);

  afterAll(async () => {
    rollupSetup.context.wallet.updateNode(rollupSetup.context.aztecNode);
    if (rpcServer) {
      await stopAztecNodeRpcServer(rpcServer);
    }
    await rollupSetup.teardown();
  });

  async function measuredSubmit(
    phase: DataPoint['phase'],
    section: string,
    latencyMs: number,
    from: AztecAddress,
    operations: l2Ops.Operation[],
  ): Promise<{ result: l2Ops.SubmitResult; point: DataPoint }> {
    bench.beginSection(section);
    const timer = new Timer();
    const result = await l2Ops.submit({ wallet: rollupSetup.context.wallet, node: bench.node }, from, {
      contract: portal.contract,
      signer: portal.signer,
      operations,
      resolveSpendMetadata: portal.resolveSpendMetadata,
    });
    const wallMs = timer.ms();
    bench.beginSection('idle');

    const roundTrips = bench.roundTripsFor(section);
    const sendTx = roundTrips.find(rt => rt.methods.includes('sendTx'));
    const sectionEndMs = roundTrips.reduce((acc, rt) => Math.max(acc, rt.startMs + rt.durationMs), 0);
    const inclusionMs = sendTx ? sectionEndMs - sendTx.startMs : 0;
    const point: DataPoint = {
      section,
      phase,
      latencyMs,
      notesSpent: result.tokenOperation.spentNotes.length,
      depositsClaimed: result.tokenOperation.deposits.length,
      wallMs,
      inclusionMs,
      clientMs: wallMs - inclusionMs,
      ...summarizeSimStats(result.simulationStats),
      rpc: bench.statsFor(section),
      pollCalls: roundTrips
        .filter(rt => rt.methods.every(m => m === 'getTxReceipt'))
        .reduce((acc, rt) => acc + rt.methods.length, 0),
    };
    logger.info(
      `${section}: wall=${Math.round(wallMs)}ms client=${Math.round(point.clientMs)}ms ` +
        `http=${point.rpc.roundTrips} rpc=${point.rpc.rpcCalls} notes=${point.notesSpent}`,
    );
    return { result, point };
  }

  it(
    'measures the regular flow as the balance fragments, under increasing node latency',
    async () => {
      const points: DataPoint[] = [];
      const sweepOracles: { section: string; stats?: SimulationStats }[] = [];

      for (const latencyMs of LATENCIES_MS) {
        for (const k of FRAGMENTATION_LEVELS) {
          bench.setLatency(latencyMs);

          for (let i = 1; i <= k; i++) {
            const { point } = await measuredSubmit(
              'fragment',
              `fragment rtt=${latencyMs} k=${k} ${i}/${k}`,
              latencyMs,
              alice,
              [{ kind: 'transfer', from: alice, to: bob, amount: NOTE_AMOUNT }],
            );
            points.push(point);
          }

          const { result, point } = await measuredSubmit('sweep', `sweep rtt=${latencyMs} notes=${k}`, latencyMs, bob, [
            { kind: 'transfer', from: bob, to: alice, amount: NOTE_AMOUNT * BigInt(k) },
          ]);
          // The datapoint label is only meaningful if the sweep really spent bob's k fragments.
          expect(result.tokenOperation.spentNotes).toHaveLength(k);
          expect(result.tokenOperation.deposits).toHaveLength(0);
          points.push(point);
          sweepOracles.push({ section: point.section, stats: result.simulationStats });
        }
      }

      bench.setLatency(0);
      bench.beginSection('verify');
      expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(0n);

      logger.info(`\n${formatTable(points)}`);
      for (const { section, stats } of sweepOracles) {
        const point = points.find(p => p.section === section)!;
        const oracleTimes = Object.fromEntries(
          Object.entries(aggregateOracles(stats)).map(([name, o]) => [name, Math.round(o.totalMs)]),
        );
        logger.info(`${section} rpc: ${topEntries(point.rpc.perMethod, 8)}`);
        logger.info(`${section} oracle ms: ${topEntries(oracleTimes, 8)}`);
      }

      mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
      writeFileSync(
        OUTPUT_PATH,
        JSON.stringify(
          {
            createdAt: new Date().toISOString(),
            config: {
              fragmentationLevels: FRAGMENTATION_LEVELS,
              latenciesMs: LATENCIES_MS,
              batchWindowMs: BATCH_WINDOW_MS,
              noteAmount: Number(NOTE_AMOUNT),
            },
            datapoints: points,
          },
          null,
          2,
        ),
      );
      logger.info(`Benchmark baseline written to ${OUTPUT_PATH}`);
    },
    TIMEOUT,
  );
});
