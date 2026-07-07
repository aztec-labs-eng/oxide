// Benchmark of the regular oxide-token transfer flow (`l2Ops.submit`), built to answer four
// questions against one shared environment:
//   1. How does cost grow as the sender's balance fragments into more notes (UTXO model)?
//   2. How does cost grow with the sender's transaction history (tag indexes, note reconciliation)?
//   3. Where does the time go — simulation, witness hydration + TEE signing, proving, inclusion?
//   4. How does node latency amplify all of the above (per-round-trip artificial delay)?
//
// The wallet's PXE and the oxide-client flow are pointed at an `InstrumentedNodeClient` — the
// production JSON-RPC client (with its call batching) talking to the in-process node over real
// HTTP — so RPC-call and round-trip counts match what a testnet deployment would produce.
//
// Fragmentation and history are separately controlled per measurement cell. Each cell (k notes,
// h history, rtt) gets a FRESH pre-funded account with its own ephemeral wallet/PXE — tag indexes
// live on-chain per (sender, recipient) pair, so reusing an account would leak history between
// cells. Cell recipe: the master account funds the user with h×amount, the user sends it back in
// h one-note transfers (each recorded as a `history` datapoint — the fine-grained history curve),
// the master then sends k fragments, and the user sweeps k×amount back in one transfer that must
// spend all k notes — the measured `sweep` datapoint, tagged {notes: k, history: h}. Cell setup,
// funding and history-building run at zero injected latency; only fragments + the sweep run at
// the cell's rtt. The master's own `fragment` sends accumulate across the whole session and
// double as the session-drift control series.
//
// Default cells: fragmentation curve (h=0, k ∈ BENCH_FRAGMENTATION_LEVELS), history curve
// (k=1, h ∈ BENCH_HISTORY_LEVELS), and combined corners (BENCH_COMBINED_CELLS, "k:h" pairs) —
// isolating each dimension while still measuring their combined effect.
//
// Every datapoint is split along `l2Ops.submit`'s phases (via its `onPhase` hook): `simulate`
// (PXE sync + private execution), `hydrate` (witness fan-out + TEE signing), `prove` (the wallet's
// re-execution before broadcast) and `inclusion` (broadcast + receipt wait). The prove split
// matters: when no block lands between simulation and proving — the common case in this
// sequential benchmark — the PXE serves the re-execution from cache and the prove phase shows
// near-zero node traffic. On a moving chain the anchor block advances and the prove phase
// re-fetches cold, so treat measured prove-phase traffic as a lower bound.
//
// Not part of `test:e2e` / CI (`.bench.ts`, not `.test.ts`). Run on demand with
//   yarn workspace @oxide/end-to-end run test:bench
// Knobs: BENCH_FRAGMENTATION_LEVELS=1,2,4,8  BENCH_HISTORY_LEVELS=8,32  BENCH_COMBINED_CELLS=8:32
//        BENCH_LATENCIES_MS=0,50  BENCH_BATCH_WINDOW_MS=0
//        BENCH_OUTPUT=bench-out/transfer_flow_bench.json
// Plot/compare reports with bench_viewer.html (drag the JSON onto it).
import { NO_FROM } from '@aztec/aztec.js/account';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { Wallet } from '@aztec/aztec.js/wallet';
import { getLogger, setupPXEAndGetWallet } from '@aztec/end-to-end/fixtures/utils.js';
import type { ContractInstanceWithAddress } from '@aztec/stdlib/contract';
import type { SimulationStats } from '@aztec/stdlib/tx';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';

import { jest } from '@jest/globals';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { InstrumentedNodeClient, type RpcRoundTrip } from './test_utils/instrumented_node_client.js';
import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 3_600_000;

function envNumberList(name: string, fallback: string): number[] {
  const values = (process.env[name] ?? fallback)
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => Number.isFinite(n) && n >= 0);
  return values;
}

/** Fragmentation curve: notes the sweep must spend, at zero controlled history. */
const FRAGMENTATION_LEVELS = envNumberList('BENCH_FRAGMENTATION_LEVELS', '1,2,4,8').filter(k => k >= 1);
/** History curve: transfers the user performs before a 1-note sweep. */
const HISTORY_LEVELS = envNumberList('BENCH_HISTORY_LEVELS', '8,32').filter(h => h >= 1);
/** Combined cells, "k:h" pairs. */
const COMBINED_CELLS = (process.env.BENCH_COMBINED_CELLS ?? '8:32')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean)
  .map(s => {
    const [k, h] = s.split(':').map(Number);
    if (!Number.isFinite(k) || !Number.isFinite(h) || k < 1 || h < 0) {
      throw new Error(`BENCH_COMBINED_CELLS entry "${s}" is not "k:h"`);
    }
    return { k, h };
  });
/** Artificial per-round-trip latencies to repeat all cells under. */
const LATENCIES_MS = envNumberList('BENCH_LATENCIES_MS', '0,50');
const BATCH_WINDOW_MS = envNumberList('BENCH_BATCH_WINDOW_MS', '0')[0];
const OUTPUT_PATH = path.resolve(process.env.BENCH_OUTPUT ?? 'bench-out/transfer_flow_bench.json');

const NOTE_AMOUNT = 100n;

interface Cell {
  k: number;
  h: number;
  latencyMs: number;
}

const CELLS: Cell[] = LATENCIES_MS.flatMap(latencyMs => [
  ...FRAGMENTATION_LEVELS.map(k => ({ k, h: 0, latencyMs })),
  ...HISTORY_LEVELS.map(h => ({ k: 1, h, latencyMs })),
  ...COMBINED_CELLS.map(({ k, h }) => ({ k, h, latencyMs })),
]);

const MAX_K = Math.max(...CELLS.map(c => c.k));
const MAX_H = Math.max(0, ...CELLS.map(c => c.h));
const DEPOSIT_AMOUNT = NOTE_AMOUNT * BigInt(MAX_K + MAX_H);

/** Wall time + transport traffic of one pipeline phase of one measured submit. */
interface PhaseStats {
  wallMs: number;
  roundTrips: number;
  rpcCalls: number;
  injectedLatencyMs: number;
}

interface DataPoint {
  section: string;
  /** fragment = master send (session-drift control); history = user warm-up send; sweep = measured. */
  kind: 'fragment' | 'history' | 'sweep';
  latencyMs: number;
  notesSpent: number;
  depositsClaimed: number;
  /** Controlled transfers the sending account had performed before this one (history/sweep kinds). */
  historyDepth?: number;
  /** Whole `l2Ops.submit`, phases + inclusion included. */
  wallMs: number;
  /** PXE sync + private execution of the batch (cold — first execution of these calls). */
  simulate: PhaseStats;
  /** Deposit witnesses + ancestor-effects hints + TEE signing + capsule building. */
  hydrate: PhaseStats;
  /** Wallet re-execution up to broadcast. Near-zero rpc here = PXE cache hit (anchor unmoved). */
  prove: PhaseStats;
  /** `sendTx` broadcast + receipt polling until mined — chain time, not client work. */
  inclusion: PhaseStats & { pollCalls: number };
  /** PXE-reported internals of the simulate phase. */
  simSyncMs?: number;
  simWitgenMs?: number;
  pxeNodeCalls?: number;
  pxeNodeRoundTrips?: number;
  pxeNodeBlockingMs?: number;
  /** RPC call count per method over the whole submit. */
  perMethod: Record<string, number>;
}

function summarizeSimStats(stats: SimulationStats | undefined): Partial<DataPoint> {
  if (!stats) {
    return {};
  }
  const perMethod = Object.values(stats.nodeRPCCalls.perMethod);
  return {
    simSyncMs: stats.timings.sync,
    simWitgenMs: stats.timings.perFunction.reduce((acc, f) => acc + f.time, 0),
    pxeNodeCalls: perMethod.reduce((acc, m) => acc + m.times.length, 0),
    pxeNodeRoundTrips: stats.nodeRPCCalls.roundTrips.roundTrips,
    pxeNodeBlockingMs: stats.nodeRPCCalls.roundTrips.totalBlockingTime,
  };
}

function aggregateRoundTrips(roundTrips: RpcRoundTrip[], wallMs: number): PhaseStats {
  return {
    wallMs,
    roundTrips: roundTrips.length,
    rpcCalls: roundTrips.reduce((acc, rt) => acc + rt.methods.length, 0),
    injectedLatencyMs: roundTrips.reduce((acc, rt) => acc + rt.injectedLatencyMs, 0),
  };
}

function countPerMethod(roundTrips: RpcRoundTrip[]): Record<string, number> {
  const perMethod: Record<string, number> = {};
  for (const rt of roundTrips) {
    for (const method of rt.methods) {
      perMethod[method] = (perMethod[method] ?? 0) + 1;
    }
  }
  return perMethod;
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
    'hist',
    'wall',
    'sim',
    'hyd',
    'prv',
    'incl',
    'rpc s/h/p/i',
    'http s/h/p/i',
    'inj',
    'sync',
    'witgen',
  ];
  const ms = (v?: number) => (v === undefined ? '-' : `${Math.round(v)}`);
  const rows = points.map(p => [
    p.section,
    `${p.latencyMs}`,
    `${p.notesSpent}`,
    p.historyDepth === undefined ? '-' : `${p.historyDepth}`,
    ms(p.wallMs),
    ms(p.simulate.wallMs),
    ms(p.hydrate.wallMs),
    ms(p.prove.wallMs),
    ms(p.inclusion.wallMs),
    [p.simulate, p.hydrate, p.prove, p.inclusion].map(ph => ph.rpcCalls).join('/'),
    [p.simulate, p.hydrate, p.prove, p.inclusion].map(ph => ph.roundTrips).join('/'),
    ms(p.simulate.injectedLatencyMs + p.hydrate.injectedLatencyMs + p.prove.injectedLatencyMs),
    ms(p.simSyncMs),
    ms(p.simWitgenMs),
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join('  ');
  return [line(headers), ...rows.map(line)].join('\n');
}

/** Wallet + token handle a submit runs through — the master's or a cell user's ephemeral one. */
interface Actor {
  wallet: Wallet;
  contract: Contract;
}

describe('transfer flow benchmark', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let master: AztecAddress;
  let masterActor: Actor;
  let tokenInstance: ContractInstanceWithAddress;
  let rpcServer: AztecNodeRpcServer | undefined;
  let bench: InstrumentedNodeClient;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // Transfers never need epoch proofs, so skip the prover node. One funded account per cell (all
    // pre-funded with fee juice at genesis, deployed lazily at cell start) plus the master.
    rollupSetup = await RollupSetup.create({
      numberOfAccounts: 1,
      setupOptions: { startProverNode: false, numberOfInitialFundedAccounts: 1 + CELLS.length },
    });
    // `RollupSetup.create` disables the watcher's fake proving because withdrawal tests need a real
    // prover to drive the outbox. This benchmark sends many transfers between the same parties, and
    // the PXE only finalizes sender tagging indexes once the tx's block is proven — without a
    // moving proven tip the 20-index unfinalized window overflows. Fake proving keeps it moving.
    rollupSetup.context.watcher.setIsMarkingAsProven(true);
    [master] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    logger.info(`Depositing ${DEPOSIT_AMOUNT} to the master account`);
    const messageSecret = Fr.random();
    const { event } = await portal.deposit(master, DEPOSIT_AMOUNT, messageSecret);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.storeUnclaimedDeposit(master, DEPOSIT_AMOUNT, messageSecret, event!.leafIndex);

    // From here on, all node traffic — every PXE's and oxide-client's — goes through the
    // instrumented production JSON-RPC client against the in-process node.
    rpcServer = await startAztecNodeRpcServer(rollupSetup);
    bench = new InstrumentedNodeClient(rpcServer.url, BATCH_WINDOW_MS);
    rollupSetup.context.wallet.updateNode(bench.node);
    masterActor = { wallet: rollupSetup.context.wallet, contract: portal.contract };
    const tokenMetadata = await rollupSetup.context.wallet.getContractMetadata(portal.contract.address);
    tokenInstance = tokenMetadata.instance!;
  }, TIMEOUT);

  afterAll(async () => {
    rollupSetup.context.wallet.updateNode(rollupSetup.context.aztecNode);
    if (rpcServer) {
      await stopAztecNodeRpcServer(rpcServer);
    }
    await rollupSetup.teardown();
  });

  function submitVia(
    actor: Actor,
    from: AztecAddress,
    operations: l2Ops.Operation[],
    onPhase?: (phase: l2Ops.SubmitPhase) => void,
  ) {
    return l2Ops.submit({ wallet: actor.wallet, node: bench.node }, from, {
      contract: actor.contract,
      signer: portal.signer,
      operations,
      resolveSpendMetadata: portal.resolveSpendMetadata,
      onPhase,
    });
  }

  async function measuredSubmit(
    kind: DataPoint['kind'],
    section: string,
    latencyMs: number,
    actor: Actor,
    from: AztecAddress,
    operations: l2Ops.Operation[],
    extras: Pick<DataPoint, 'historyDepth'> = {},
  ): Promise<{ result: l2Ops.SubmitResult; point: DataPoint }> {
    const phaseStartMs: Partial<Record<l2Ops.SubmitPhase, number>> = {};
    const startMs = bench.nowMs();
    const result = await submitVia(actor, from, operations, phase => {
      phaseStartMs[phase] = bench.nowMs();
      bench.beginSection(`${section}#${phase}`);
    });
    const endMs = bench.nowMs();
    bench.beginSection('idle');

    // The prove-and-send phase splits at the `sendTx` round trip: everything before it is the
    // wallet's proving re-execution, the broadcast + receipt polling after it is inclusion wait.
    const proveAndSend = bench.roundTripsFor(`${section}#prove-and-send`);
    const sendTxStartMs = proveAndSend.find(rt => rt.methods.includes('sendTx'))?.startMs ?? endMs;
    const simulateRts = bench.roundTripsFor(`${section}#simulate`);
    const hydrateRts = bench.roundTripsFor(`${section}#hydrate`);
    const proveRts = proveAndSend.filter(rt => rt.startMs < sendTxStartMs);
    const inclusionRts = proveAndSend.filter(rt => rt.startMs >= sendTxStartMs);

    const point: DataPoint = {
      section,
      kind,
      latencyMs,
      notesSpent: result.tokenOperation.spentNotes.length,
      depositsClaimed: result.tokenOperation.deposits.length,
      ...extras,
      wallMs: endMs - startMs,
      simulate: aggregateRoundTrips(simulateRts, phaseStartMs.hydrate! - phaseStartMs.simulate!),
      hydrate: aggregateRoundTrips(hydrateRts, phaseStartMs['prove-and-send']! - phaseStartMs.hydrate!),
      prove: aggregateRoundTrips(proveRts, sendTxStartMs - phaseStartMs['prove-and-send']!),
      inclusion: {
        ...aggregateRoundTrips(inclusionRts, endMs - sendTxStartMs),
        pollCalls: inclusionRts.flatMap(rt => rt.methods).filter(m => m === 'getTxReceipt').length,
      },
      ...summarizeSimStats(result.simulationStats),
      perMethod: countPerMethod([...simulateRts, ...hydrateRts, ...proveAndSend]),
    };
    logger.info(
      `${section}: wall=${Math.round(point.wallMs)}ms sim=${Math.round(point.simulate.wallMs)}ms ` +
        `hyd=${Math.round(point.hydrate.wallMs)}ms prv=${Math.round(point.prove.wallMs)}ms ` +
        `incl=${Math.round(point.inclusion.wallMs)}ms rpc=${point.simulate.rpcCalls}/${point.hydrate.rpcCalls}/` +
        `${point.prove.rpcCalls}/${point.inclusion.rpcCalls} notes=${point.notesSpent}`,
    );
    return { result, point };
  }

  it(
    'measures the regular flow across fragmentation, history, and node latency',
    async () => {
      const points: DataPoint[] = [];
      const sweepOracles: { section: string; stats?: SimulationStats }[] = [];
      const { initialFundedAccounts, wallet: masterWallet } = rollupSetup.context;

      for (const [cellIndex, cell] of CELLS.entries()) {
        const { k, h, latencyMs } = cell;
        const cellName = `c${cellIndex} rtt=${latencyMs} notes=${k} hist=${h}`;
        logger.info(`--- cell ${cellName} (${cellIndex + 1}/${CELLS.length}) ---`);

        // Fresh user: own account (virgin on-chain tag pairs) + own ephemeral wallet/PXE. Cell
        // setup, funding and history-building run without injected latency; only the fragments
        // and the measured sweep run at the cell's rtt.
        bench.setLatency(0);
        bench.beginSection(`${cellName} setup`);
        const userData = initialFundedAccounts[1 + cellIndex];
        const user = userData.address;
        const { wallet: userWallet, teardown: teardownUserWallet } = await setupPXEAndGetWallet(
          bench.node,
          {},
          logger,
          `bench-${cellIndex}`,
        );
        try {
          const manager = await userWallet.createSchnorrAccount(userData.secret, userData.salt, userData.signingKey);
          const deployMethod = await manager.getDeployMethod();
          // The Schnorr account class was published when the master account deployed in setup.
          await deployMethod.send({ from: NO_FROM, skipClassPublication: true });
          await userWallet.registerSender(master);
          await userWallet.registerContract(tokenInstance, OxideTokenContract.artifact);
          const userActor: Actor = {
            wallet: userWallet,
            contract: OxideTokenContract.at(portal.contract.address, userWallet),
          };
          // The master must discover the user's sends (returned funds) and resolve the user's
          // keys when sending fragments to them.
          await masterWallet.registerSender(user);
          await masterWallet.registerContract(manager.getInstance());

          if (h > 0) {
            await submitVia(masterActor, master, [
              { kind: 'transfer', from: master, to: user, amount: NOTE_AMOUNT * BigInt(h) },
            ]);
            for (let i = 1; i <= h; i++) {
              const { point } = await measuredSubmit(
                'history',
                `${cellName} history ${i}/${h}`,
                0,
                userActor,
                user,
                [{ kind: 'transfer', from: user, to: master, amount: NOTE_AMOUNT }],
                { historyDepth: i - 1 },
              );
              points.push(point);
            }
          }

          bench.setLatency(latencyMs);
          for (let i = 1; i <= k; i++) {
            const { point } = await measuredSubmit(
              'fragment',
              `${cellName} fragment ${i}/${k}`,
              latencyMs,
              masterActor,
              master,
              [{ kind: 'transfer', from: master, to: user, amount: NOTE_AMOUNT }],
            );
            points.push(point);
          }

          const { result, point } = await measuredSubmit(
            'sweep',
            `${cellName} sweep`,
            latencyMs,
            userActor,
            user,
            [{ kind: 'transfer', from: user, to: master, amount: NOTE_AMOUNT * BigInt(k) }],
            { historyDepth: h },
          );
          // The datapoint label is only meaningful if the sweep really spent the k fragments.
          expect(result.tokenOperation.spentNotes).toHaveLength(k);
          expect(result.tokenOperation.deposits).toHaveLength(0);
          points.push(point);
          sweepOracles.push({ section: point.section, stats: result.simulationStats });
        } finally {
          bench.setLatency(0);
          bench.beginSection('idle');
          await userWallet.stop();
          await teardownUserWallet();
        }
      }

      bench.beginSection('verify');
      // Every cell returns all funds to the master, so the full deposit must be back.
      expect(await portal.getPrivateBalance(master)).toBe(DEPOSIT_AMOUNT);

      logger.info(`\n${formatTable(points)}`);
      for (const { section, stats } of sweepOracles) {
        const point = points.find(p => p.section === section)!;
        const oracleTimes = Object.fromEntries(
          Object.entries(aggregateOracles(stats)).map(([name, o]) => [name, Math.round(o.totalMs)]),
        );
        logger.info(`${section} rpc: ${topEntries(point.perMethod, 8)}`);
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
              historyLevels: HISTORY_LEVELS,
              combinedCells: COMBINED_CELLS,
              latenciesMs: LATENCIES_MS,
              batchWindowMs: BATCH_WINDOW_MS,
              noteAmount: Number(NOTE_AMOUNT),
              walletModel: 'fresh-account-and-wallet-per-cell',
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
