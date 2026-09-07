import { AztecAddress } from '@aztec/aztec.js/addresses';
import { DomainSeparator } from '@aztec/constants';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { sleep } from '@aztec/foundation/sleep';
import type { BlockHash } from '@aztec/stdlib/block';
import { computeL2ToL1MessageHash, computeLogTag } from '@aztec/stdlib/hash';
import { type LogResult, PrivateLog, SiloedTag, Tag } from '@aztec/stdlib/logs';
import { HashedValues, Tx, TxEffect, TxHash } from '@aztec/stdlib/tx';

import { encodeDepositIntentData, encodeIntentPayload } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { computeSiloedWithdrawalTag } from '@oxide/oxide-client/published_withdrawal.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import { packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';
import { TEE_METADATA_DA_TAG } from '@oxide/oxide-lib/oxide_constants.gen.js';

import {
  BATCH_SUBMITTER__POLLING_INTERVAL_MS,
  TX_SOURCE__POLLING_INTERVAL_MS,
} from '@atlatl/atlatl-js/withdrawal_processor/config.js';
import { describe, expect, it } from '@jest/globals';
import { writeFile } from 'node:fs/promises';

import type { RelayerMode } from '../cli/config.js';
import { DEFAULT_DEPOSIT_POLL_INTERVAL_MS } from '../deposits/deposit_relayer.js';
import { sipaBroadcastEventSelector } from '../deposits/sipa_broadcast.js';
import { DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS } from '../fpc_funding/fpc_funder_caller.js';
import { DEFAULT_L1_OPERATIONS_POLL_INTERVAL_MS } from '../l1_operations/l1_operation_relayer.js';
import { DEFAULT_WITHDRAWAL_POLL_INTERVAL_MS } from '../withdrawals/index.js';
import { type NodeCall, type NodeFault, maxCallsInAnyMinute, startCountingNodeServer } from './node_server.js';
import { CURRENT_PORTAL, L2_PORTAL, bootRelayer } from './relayer_boot.js';
import { SimulatedChain, type SimulatedChainOptions } from './simulated_chain.js';

const ALL_MODES: RelayerMode[] = ['deposits', 'withdrawals', 'l1-operations', 'fpc-funding'];
const STEADY_WINDOW_MS = 30_000;
const BOUNDED_WINDOW_MS = 75_000;
const CAP_PER_60S = 120;
const L2_SLOT_MS = 36_000;
const DRAIN_MS = 1_000;
const KEYED_RETRY_BUDGET_MS = 3_750;
const IDLE_HEIGHT = 10;
const BURST_SIZE = 20;
const ARTIFACT = new URL('../../node-call-rates.json', import.meta.url);
const SCHEMA_VERSION = 1;
const METRIC =
  'wireMethodAttempts: one count per JSON-RPC method in every HTTP request the node received, retries included';

const MEASURED_ON_2026_09_07 = {
  steadyIdleAllModesPerSecond: 0.64,
  withdrawalsAlonePerSecond: 0.07,
  coldStart10000Calls: 1237,
  withdrawalBurstCallsPerWithdrawal: 10,
  eventToActionMarginMs: 2_000,
};
const BOUND_MARGIN = 1.5;

interface Condition {
  name: string;
  modes: RelayerMode[];
  historicalCount?: number;
  chain?: SimulatedChainOptions;
  startHeight?: number;
  coldStart?: boolean;
  windowMs?: number;
  apiKey?: string;
  latencyMs?: number;
  rateLimit?: boolean;
  drive?: (chain: SimulatedChain, elapsedMs: number, fired: Set<string>) => Promise<void>;
  eventToAction?: (chain: SimulatedChain, calls: NodeCall[]) => number | undefined;
  note?: string;
}

interface Measurement {
  condition: string;
  inputs: {
    modes: RelayerMode[];
    historicalCount: number;
    startHeight: number;
    txsPerBlock: number;
    latencyMs: number;
    rateLimit: boolean;
    apiKey: boolean;
    windowMs: number | 'wire catch-up';
  };
  durationMs: number;
  calls: number;
  byMethod: Record<string, number>;
  perSecond: number;
  perMinute: number;
  max60s: number;
  perSlot: number;
  eventToActionMs?: number;
  dominant: string;
  dominantShare: number;
  note?: string;
}

const round = (value: number) => Math.round(value * 100) / 100;

const once = (fired: Set<string>, key: string, afterMs: number, elapsedMs: number, run: () => Promise<void>) => {
  if (elapsedMs >= afterMs && !fired.has(key)) {
    fired.add(key);
    return run();
  }
  return Promise.resolve();
};

async function sipaBroadcastLogs(chain: SimulatedChain, count: number): Promise<void> {
  const calldataSelector = await sipaBroadcastEventSelector();
  const tag = await computeLogTag(
    SIPABroadcasterContract.events.SIPABroadcast.eventSelector.toField(),
    DomainSeparator.EVENT_LOG_TAG,
  );
  const intent = encodeIntentPayload(encodeDepositIntentData(`0x${'ab'.repeat(32)}`), '0x');
  const { bytesLen, fields } = packIntentPayload(Buffer.from(intent.slice(2), 'hex'));
  const block = chain.blockAt(chain.height);
  for (let i = 0; i < count; i++) {
    const txHash = TxHash.random();
    const calldata = await HashedValues.fromArgs([
      calldataSelector.toField(),
      EthAddress.random().toField(),
      EthAddress.random().toField(),
      EthAddress.random().toField(),
      EthAddress.random().toField(),
      new Fr(1n),
      new Fr(bytesLen),
      ...fields,
    ]);
    chain.addTx(Tx.from({ ...Tx.random({ txHash }), publicFunctionCalldata: [calldata] }), txHash);
    const log: LogResult = {
      logData: [tag],
      blockNumber: block.number,
      blockHash: await block.hash(),
      blockTimestamp: BigInt(Math.floor(Date.now() / 1000)),
      txHash,
      txIndexWithinBlock: i,
      logIndexWithinTx: 0,
    };
    chain.addPublicLog(AztecAddress.fromStringUnsafe(L2_PORTAL), tag, log);
  }
}

async function withdrawalTxEffects(count: number, anchorBlockHash: BlockHash): Promise<TxEffect[]> {
  const l2Portal = AztecAddress.fromStringUnsafe(L2_PORTAL);
  const l1Portal = EthAddress.fromString(CURRENT_PORTAL);
  const siloedWithdrawalTag = await computeSiloedWithdrawalTag(l2Portal);
  const metadataTag = (await SiloedTag.computeFromTagAndApp(new Tag(new Fr(TEE_METADATA_DA_TAG)), l2Portal)).value;
  const effects: TxEffect[] = [];
  for (let i = 0; i < count; i++) {
    const l1Recipient = EthAddress.random();
    const amount = 1_000_000n;
    const processorTip = 1_000n;
    const proverTip = 100n;
    const randomness = Fr.random();
    const withdrawalLog = PrivateLog.random(siloedWithdrawalTag);
    [
      l1Recipient.toField(),
      new Fr(amount),
      new Fr(processorTip),
      new Fr(proverTip),
      randomness,
      Fr.ZERO,
      Fr.ZERO,
      Fr.ZERO,
      Fr.ZERO,
    ].forEach((field, index) => {
      withdrawalLog.fields[index + 1] = field;
    });
    const metadataLog = PrivateLog.random(metadataTag);
    [Fr.random(), Fr.random(), Fr.random(), Fr.random(), Fr.fromBuffer(anchorBlockHash.toBuffer())].forEach(
      (field, index) => {
        metadataLog.fields[index + 1] = field;
      },
    );
    const messageHash = computeL2ToL1MessageHash({
      l2Sender: l2Portal,
      l1Recipient: l1Portal,
      content: getWithdrawContentHash(l1Recipient, amount, processorTip, proverTip, randomness),
      rollupVersion: new Fr(1),
      chainId: new Fr(31337),
    });
    const effect = await TxEffect.random({ numPrivateLogs: 0, numL2ToL1Msgs: 0, numPublicCallsPerTx: 0 });
    effect.privateLogs = [withdrawalLog, metadataLog];
    effect.l2ToL1Msgs = [messageHash];
    effects.push(effect);
  }
  return effects;
}

async function withdrawalBurst(chain: SimulatedChain, count: number): Promise<void> {
  await chain.advance(1, await withdrawalTxEffects(count, await chain.blockAt(1).hash()));
}

const coldStart = (behind: number): Condition => ({
  name: `cold-start-behind-${behind}`,
  modes: ALL_MODES,
  startHeight: behind,
  coldStart: true,
  chain: { txsPerBlock: behind >= 1_000 ? 0 : 1 },
  note: 'wire catch-up: from boot until the block stream served the tip, polled twice more, and the syncers polled once',
});

const steady = (
  name: string,
  modes: RelayerMode[],
  historicalCount = 0,
  extra: Partial<Condition> = {},
): Condition => ({
  name,
  modes,
  historicalCount,
  startHeight: IDLE_HEIGHT,
  ...extra,
});

const CONDITIONS: Condition[] = [
  coldStart(0),
  coldStart(100),
  coldStart(1_000),
  coldStart(10_000),
  steady('steady-idle-all-modes', ALL_MODES, 0, { windowMs: BOUNDED_WINDOW_MS, note: 'no new block' }),
  steady('one-block-per-slot', ALL_MODES, 0, {
    windowMs: BOUNDED_WINDOW_MS,
    drive: async (chain, elapsed, fired) => {
      for (let slot = 0; slot * L2_SLOT_MS + 1_000 < BOUNDED_WINDOW_MS; slot++) {
        await once(fired, `block-${slot}`, slot * L2_SLOT_MS + 1_000, elapsed, () => chain.advance(1));
      }
    },
    note: `one block lands at 1 s of every ${L2_SLOT_MS / 1000} s slot`,
  }),
  steady('sipa-broadcast-burst', ['deposits'], 0, {
    windowMs: L2_SLOT_MS,
    drive: (chain, elapsed, fired) =>
      once(fired, 'burst', 1_000, elapsed, async () => {
        await chain.advance(1);
        await sipaBroadcastLogs(chain, BURST_SIZE);
      }),
    eventToAction: (chain, calls) => firstActionAfter(calls, 'getTxByHash', chain.lastLogAddedAt),
    note: `${BURST_SIZE} SIPA broadcast logs and txs in one block at 1 s of one slot; node-side discovery only; event to action is the last log injected to the first getTxByHash`,
  }),
  steady('withdrawal-burst', ['withdrawals'], 0, {
    windowMs: L2_SLOT_MS,
    drive: async (chain, elapsed, fired) => {
      await once(fired, 'burst', 1_000, elapsed, () => withdrawalBurst(chain, BURST_SIZE));
      await once(fired, 'proven-1', 4_000, elapsed, () => chain.advance(1));
      await once(fired, 'proven-2', 7_000, elapsed, () => chain.advance(1));
    },
    eventToAction: (chain, calls) =>
      firstActionAfter(calls, 'getL2ToL1MembershipWitness', chain.provenAt(BURST_CHECKPOINT)),
    note: `${BURST_SIZE} tagged withdrawals in one block at 1 s of one slot, proven by two later blocks; the fake TEE signer refuses the finalization; event to action is proven to the first getL2ToL1MembershipWitness`,
  }),
  steady('deposit-and-withdrawal-burst', ['deposits', 'withdrawals'], 0, {
    windowMs: L2_SLOT_MS,
    drive: async (chain, elapsed, fired) => {
      await once(fired, 'burst', 1_000, elapsed, async () => {
        await withdrawalBurst(chain, BURST_SIZE);
        await sipaBroadcastLogs(chain, BURST_SIZE);
      });
      await once(fired, 'proven-1', 4_000, elapsed, () => chain.advance(1));
      await once(fired, 'proven-2', 7_000, elapsed, () => chain.advance(1));
    },
    note: `${BURST_SIZE} SIPA broadcasts and ${BURST_SIZE} tagged withdrawals in the same block at 1 s of one slot`,
  }),
  steady('historical-withdrawals-1', ['withdrawals'], 1, { windowMs: BOUNDED_WINDOW_MS }),
  steady('historical-withdrawals-5', ['withdrawals'], 5, { windowMs: BOUNDED_WINDOW_MS }),
  steady('historical-withdrawals-14', ['withdrawals'], 14, { windowMs: BOUNDED_WINDOW_MS }),
  steady('all-modes-historical-14-one-block-per-slot', ALL_MODES, 14, {
    windowMs: BOUNDED_WINDOW_MS,
    drive: async (chain, elapsed, fired) => {
      for (let slot = 0; slot * L2_SLOT_MS + 1_000 < BOUNDED_WINDOW_MS; slot++) {
        await once(fired, `block-${slot}`, slot * L2_SLOT_MS + 1_000, elapsed, () => chain.advance(1));
      }
    },
    note: 'the staging shape on a moving chain: every mode, fourteen historical entries, one block per slot',
  }),
  steady('mode-deposits-alone', ['deposits']),
  steady('mode-withdrawals-alone', ['withdrawals'], 0, { note: 'the same as historical-withdrawals-0' }),
  steady('mode-l1-operations-alone', ['l1-operations']),
  steady('mode-fpc-funding-alone', ['fpc-funding']),
  steady('rate-limit-storm-keyed', ['deposits', 'withdrawals'], 0, {
    apiKey: 'diagnostics',
    rateLimit: true,
    note: 'after the first cycle every call answers HTTP 429; a fixed 4 s warm-up exceeds the 3.75 s keyed retry budget; the client sends x-api-key and retries each call four times',
  }),
  steady('rate-limit-storm-anonymous', ['deposits', 'withdrawals'], 0, {
    rateLimit: true,
    note: 'after the first cycle every call answers HTTP 429; no API key, no retry',
  }),
  steady('stalled-node', ALL_MODES, 0, { windowMs: BOUNDED_WINDOW_MS, note: 'no new block for 75 s' }),
  steady('node-latency-250ms', ALL_MODES, 0, {
    windowMs: BOUNDED_WINDOW_MS,
    latencyMs: 250,
    note: 'every answer delayed 250 ms',
  }),
];

const underCap = (row: Measurement) => expect(row.max60s).toBeLessThanOrEqual(CAP_PER_60S);

const BOUNDS: Record<string, (row: Measurement) => void> = {
  'steady-idle-all-modes': row => {
    underCap(row);
    expect(row.perSecond).toBeLessThanOrEqual(MEASURED_ON_2026_09_07.steadyIdleAllModesPerSecond * BOUND_MARGIN);
  },
  'one-block-per-slot': underCap,
  'all-modes-historical-14-one-block-per-slot': underCap,
  'rate-limit-storm-keyed': underCap,
  'stalled-node': underCap,
  'node-latency-250ms': underCap,
  'mode-withdrawals-alone': row =>
    expect(row.perSecond).toBeLessThanOrEqual(MEASURED_ON_2026_09_07.withdrawalsAlonePerSecond * BOUND_MARGIN),
  'historical-withdrawals-1': underCap,
  'historical-withdrawals-5': underCap,
  'historical-withdrawals-14': underCap,
  'cold-start-behind-10000': row =>
    expect(row.calls).toBeLessThanOrEqual(MEASURED_ON_2026_09_07.coldStart10000Calls * BOUND_MARGIN),
  'mode-fpc-funding-alone': row => expect(row.calls).toBe(0),
  'sipa-broadcast-burst': row => {
    expect(row.byMethod.getTxByHash).toBeGreaterThanOrEqual(BURST_SIZE);
    expect(row.eventToActionMs).toBeLessThanOrEqual(
      DEFAULT_DEPOSIT_POLL_INTERVAL_MS + MEASURED_ON_2026_09_07.eventToActionMarginMs,
    );
  },
  'deposit-and-withdrawal-burst': row => {
    expect(row.byMethod.getTxByHash).toBeGreaterThanOrEqual(BURST_SIZE);
    expect(row.byMethod.getTxEffect).toBeGreaterThanOrEqual(BURST_SIZE);
  },
  'withdrawal-burst': row => {
    expect(row.eventToActionMs).toBeLessThanOrEqual(
      DEFAULT_WITHDRAWAL_POLL_INTERVAL_MS + MEASURED_ON_2026_09_07.eventToActionMarginMs,
    );
    expect(row.byMethod.getTxEffect).toBeGreaterThanOrEqual(BURST_SIZE);
    expect(row.byMethod.getBlockHashMembershipWitness).toBeGreaterThanOrEqual(BURST_SIZE);
    expect(row.byMethod.getPublicDataWitness).toBeGreaterThanOrEqual(BURST_SIZE);
    expect(row.calls - (row.byMethod.getChainTips ?? 0) - (row.byMethod.getBlockNumber ?? 0)).toBeLessThanOrEqual(
      BURST_SIZE * MEASURED_ON_2026_09_07.withdrawalBurstCallsPerWithdrawal * BOUND_MARGIN,
    );
  },
};

function summarize(
  condition: Condition,
  calls: NodeCall[],
  durationMs: number,
  windowMs: number | 'wire catch-up',
): Measurement {
  const byMethod: Record<string, number> = {};
  for (const call of calls) {
    byMethod[call.method] = (byMethod[call.method] ?? 0) + 1;
  }
  const sorted = Object.entries(byMethod).sort((a, b) => b[1] - a[1]);
  const seconds = durationMs / 1000;
  return {
    condition: condition.name,
    inputs: {
      modes: condition.modes,
      historicalCount: condition.historicalCount ?? 0,
      startHeight: condition.startHeight ?? 0,
      txsPerBlock: condition.chain?.txsPerBlock ?? 1,
      latencyMs: condition.latencyMs ?? 0,
      rateLimit: condition.rateLimit ?? false,
      apiKey: condition.apiKey !== undefined,
      windowMs,
    },
    durationMs,
    calls: calls.length,
    byMethod: Object.fromEntries(sorted),
    perSecond: round(calls.length / seconds),
    perMinute: round((calls.length / seconds) * 60),
    max60s: maxCallsInAnyMinute(calls),
    perSlot: round((calls.length / seconds) * (L2_SLOT_MS / 1000)),
    dominant: sorted[0]?.[0] ?? '-',
    dominantShare: sorted[0] ? round(sorted[0][1] / calls.length) : 0,
    note: condition.note,
  };
}

const firstActionAfter = (calls: NodeCall[], method: string, eventAt: number | undefined) => {
  if (eventAt === undefined || calls.some(call => call.method === method && call.at < eventAt)) {
    return undefined;
  }
  const action = calls.find(call => call.method === method && call.at >= eventAt);
  return action && action.at - eventAt;
};

const BURST_CHECKPOINT = IDLE_HEIGHT + 1;

const count = (calls: NodeCall[], method: string) => calls.filter(call => call.method === method).length;

const firstCycleDone = (condition: Condition, chain: SimulatedChain, calls: NodeCall[], contractCalls: string[]) => {
  const syncers = condition.modes.filter(mode => mode === 'deposits' || mode === 'l1-operations').length;
  const processors = condition.modes.includes('withdrawals') ? (condition.historicalCount ?? 0) + 1 : 0;
  const portalsRead = new Set(contractCalls.filter(call => call.endsWith(':POOL')).map(call => call.split(':')[0]))
    .size;
  return (
    count(calls, 'getNodeInfo') >= 1 &&
    count(calls, 'getBlockNumber') >= 2 * syncers &&
    portalsRead >= processors &&
    (processors === 0 || count(calls, 'getChainTips') >= 1) &&
    (chain.height === 0 || count(calls, 'getPublicLogsByTags') >= syncers) &&
    (processors === 0 || chain.servedTip >= chain.height) &&
    quietSince(calls, ['getBlock', 'getBlocks', 'getCheckpoints'], 2 * TX_SOURCE__POLLING_INTERVAL_MS)
  );
};

const quietSince = (calls: NodeCall[], methods: string[], quietMs: number) => {
  const last = calls.filter(call => methods.includes(call.method)).at(-1);
  return last === undefined || Date.now() - last.at >= quietMs;
};

async function measure(condition: Condition): Promise<Measurement> {
  const chain = await SimulatedChain.create(condition.chain);
  await chain.advance(condition.startHeight ?? 0);
  const storm = { active: false };
  const fault = (): NodeFault => (storm.active ? 'rate-limit' : 'ok');
  const node = await startCountingNodeServer(chain, { latencyMs: condition.latencyMs, fault });
  const bootedAt = Date.now();
  const relayer = await bootRelayer({
    modes: condition.modes,
    historicalCount: condition.historicalCount ?? 0,
    aztecNodeUrl: node.url,
    aztecNodeApiKey: condition.apiKey,
    depositPollIntervalMs: DEFAULT_DEPOSIT_POLL_INTERVAL_MS,
    l1OperationsPollIntervalMs: DEFAULT_L1_OPERATIONS_POLL_INTERVAL_MS,
    fpcFundingPollIntervalMs: DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS,
    rollupAnswers: {
      archiveAt: (args: readonly unknown[]) => chain.checkpointAt(Number(args[0])).archive.root.toString(),
    },
  });
  try {
    let measured: Measurement;
    if (condition.coldStart) {
      await waitForWireCatchUp(condition, chain, node.calls, relayer.l1.contractCalls, bootedAt);
      measured = summarize(condition, node.calls, Date.now() - bootedAt, 'wire catch-up');
    } else {
      await waitUntil(
        () => relayer.failure() !== undefined || firstCycleDone(condition, chain, node.calls, relayer.l1.contractCalls),
        bootedAt + 60_000,
      );
      if (condition.rateLimit) {
        const toggledAt = Date.now();
        storm.active = true;
        await waitUntil(() => node.calls.some(call => call.at >= toggledAt), toggledAt + 30_000);
        await sleep(KEYED_RETRY_BUDGET_MS + 250);
      }
      const windowMs = condition.windowMs ?? STEADY_WINDOW_MS;
      const startedAt = Date.now();
      const fired = new Set<string>();
      while (Date.now() - startedAt < windowMs) {
        await condition.drive?.(chain, Date.now() - startedAt, fired);
        await sleep(100);
      }
      const endedAt = startedAt + windowMs;
      await sleep(DRAIN_MS);
      measured = summarize(
        condition,
        node.calls.filter(call => call.at >= startedAt && call.at < endedAt),
        windowMs,
        windowMs,
      );
      measured.eventToActionMs = condition.eventToAction?.(chain, node.calls);
    }
    await relayer.stop();
    expect(relayer.failure()).toBeUndefined();
    expect(relayer.l1.unknownCalls).toEqual([]);
    return measured;
  } finally {
    await relayer.stop();
    await node.stop();
  }
}

async function waitUntil(done: () => boolean, deadline: number): Promise<void> {
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error('the relayer did not finish its first cycle in time');
    }
    await sleep(200);
  }
}

async function waitForWireCatchUp(
  condition: Condition,
  chain: SimulatedChain,
  calls: NodeCall[],
  contractCalls: string[],
  bootedAt: number,
): Promise<void> {
  await waitUntil(() => {
    const lastBlocks = calls
      .map((call, index) => (call.method === 'getBlocks' ? index : -1))
      .reduce((a, b) => Math.max(a, b), -1);
    const tipsAfter = calls.slice(lastBlocks + 1).filter(call => call.method === 'getChainTips').length;
    return chain.servedTip >= chain.height && tipsAfter >= 2 && firstCycleDone(condition, chain, calls, contractCalls);
  }, bootedAt + 600_000);
}

function renderTable(rows: Measurement[]): string {
  const header = [
    'condition',
    'modes',
    'hist',
    'window s',
    'attempts',
    '/s',
    '/min',
    '/slot',
    'dominant (share)',
    'max/60s',
    'event->action ms',
    'by method',
  ];
  const lines = rows.map(row => [
    row.condition,
    row.inputs.modes.join(','),
    String(row.inputs.historicalCount),
    (row.durationMs / 1000).toFixed(1),
    String(row.calls),
    row.perSecond.toFixed(2),
    row.perMinute.toFixed(1),
    row.perSlot.toFixed(1),
    `${row.dominant} (${Math.round(row.dominantShare * 100)}%)`,
    String(row.max60s),
    row.eventToActionMs === undefined ? '-' : String(row.eventToActionMs),
    Object.entries(row.byMethod)
      .map(([method, count]) => `${method}=${count}`)
      .join(' '),
  ]);
  const widths = header.map((_, i) => Math.max(header[i].length, ...lines.map(line => line[i].length)));
  const format = (cells: string[]) => `| ${cells.map((cell, i) => cell.padEnd(widths[i])).join(' | ')} |`;
  return [format(header), `|${widths.map(w => '-'.repeat(w + 2)).join('|')}|`, ...lines.map(format)].join('\n');
}

describe('Aztec node calls per method per operating condition', () => {
  const rows: Measurement[] = [];

  for (const condition of CONDITIONS) {
    it(condition.name, async () => {
      const row = await measure(condition);
      rows.push(row);
      BOUNDS[condition.name]?.(row);
    });
  }

  it('writes the artifact and prints the table', async () => {
    const artifact = {
      schemaVersion: SCHEMA_VERSION,
      measuredAt: new Date().toISOString(),
      metric: METRIC,
      l2SlotMs: L2_SLOT_MS,
      steadyWindowMs: STEADY_WINDOW_MS,
      drainMs: DRAIN_MS,
      pollIntervalsMs: {
        deposits: DEFAULT_DEPOSIT_POLL_INTERVAL_MS,
        l1Operations: DEFAULT_L1_OPERATIONS_POLL_INTERVAL_MS,
        fpcFunding: DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS,
        withdrawalStream: DEFAULT_WITHDRAWAL_POLL_INTERVAL_MS,
        withdrawalJobBuilder: BATCH_SUBMITTER__POLLING_INTERVAL_MS,
      },
      boundedWindowMs: BOUNDED_WINDOW_MS,
      capPer60s: CAP_PER_60S,
      samplingNote: `a steady window of ${STEADY_WINDOW_MS / 1000} s holds 3 or 4 polls of a 10 s loop, so a syncer rate carries a phase error of one poll; max/60s is the largest raw count in any half-open 60 s sub-window of the bounded ${BOUNDED_WINDOW_MS / 1000} s rows`,
      rows,
    };
    await writeFile(ARTIFACT, JSON.stringify(artifact, null, 2));
    console.log(`\n${renderTable(rows)}\n\nartifact: ${ARTIFACT.pathname}`);
    expect(rows.length).toBe(CONDITIONS.length);
    const byName = Object.fromEntries(rows.map(row => [row.condition, row]));
    const flat = Math.ceil(1.25 * byName['historical-withdrawals-1'].max60s);
    expect(byName['historical-withdrawals-5'].max60s).toBeLessThanOrEqual(flat);
    expect(byName['historical-withdrawals-14'].max60s).toBeLessThanOrEqual(flat);
  });
});
