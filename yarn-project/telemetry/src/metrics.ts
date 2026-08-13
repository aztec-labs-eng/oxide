import {
  ATTRIBUTE_DEFINITIONS,
  HTTP_RESPONSE_STATUS_CODE,
  HTTP_ROUTE,
  RELAYER_DEFER_REASON,
  RELAYER_JOB_STATUS,
  RELAYER_OUTCOME,
  RELAYER_STREAM,
  RELAYER_SUBSYSTEM,
  TEE_ROUTER_DISCOVERY_FAILURE_KIND,
  TEE_ROUTER_OUTCOME,
  TEE_ROUTER_UPSTREAM_FAILURE_KIND,
} from './attributes.js';
import { defineMetric, validateRegistry } from './metric_definition.js';

const REQUEST_ATTRIBUTES = [HTTP_ROUTE, HTTP_RESPONSE_STATUS_CODE, TEE_ROUTER_OUTCOME] as const;

export const TEE_ROUTER_REQUEST_COUNT = defineMetric({
  kind: 'counter',
  name: 'oxide.tee_router.request.count',
  description: 'Number of requests completed by tee-router.',
  unit: '{request}',
  valueType: 'int',
  requiredAttributes: REQUEST_ATTRIBUTES,
  optionalAttributes: [],
});

export const TEE_ROUTER_REQUEST_DURATION = defineMetric({
  kind: 'histogram',
  name: 'oxide.tee_router.request.duration',
  description: 'End-to-end duration of requests handled by tee-router.',
  unit: 's',
  valueType: 'double',
  requiredAttributes: REQUEST_ATTRIBUTES,
  optionalAttributes: [],
  histogramBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 180, 200],
});

// An observable gauge, not an up-down counter: awsemf renders cumulative sums as per-interval deltas,
// which would turn "current active requests" into "change in active requests". No route attribute —
// only /rpc requests are counted.
export const TEE_ROUTER_REQUEST_ACTIVE = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.tee_router.request.active',
  description: 'Number of tee-router requests currently in progress.',
  unit: '{request}',
  valueType: 'int',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const TEE_ROUTER_TARGET_ROUTABLE = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.tee_router.target.routable',
  description: 'Number of currently routable tee-router targets.',
  unit: '{target}',
  valueType: 'int',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const TEE_ROUTER_DISCOVERY_AGE = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.tee_router.discovery.age',
  description: 'Age of the most recent successful target discovery result.',
  unit: 's',
  valueType: 'double',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const TEE_ROUTER_DISCOVERY_FAILURE = defineMetric({
  kind: 'counter',
  name: 'oxide.tee_router.discovery.failure',
  description: 'Number of target discovery failures.',
  unit: '{failure}',
  valueType: 'int',
  requiredAttributes: [TEE_ROUTER_DISCOVERY_FAILURE_KIND] as const,
  optionalAttributes: [],
});

export const TEE_ROUTER_UPSTREAM_FAILURE = defineMetric({
  kind: 'counter',
  name: 'oxide.tee_router.upstream.failure',
  description: 'Number of tee-router upstream proxy failures.',
  unit: '{failure}',
  valueType: 'int',
  requiredAttributes: [TEE_ROUTER_UPSTREAM_FAILURE_KIND] as const,
  optionalAttributes: [],
});

// The registrar is a short-lived Lambda that reads each balance once per run and flushes.
export const TEE_REGISTRAR_ETH_BALANCE = defineMetric({
  kind: 'gauge',
  name: 'oxide.tee_registrar.eth_balance',
  description: 'ETH balance of the shared registrar key, in whole ETH. Pays L1 registration gas.',
  unit: '{eth}',
  valueType: 'double',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const TEE_REGISTRAR_FEE_JUICE_BALANCE = defineMetric({
  kind: 'gauge',
  name: 'oxide.tee_registrar.fee_juice_balance',
  description: "Fee-juice balance of the version's operator account, in whole units. Pays L2 signer consumes.",
  unit: '{fee_juice}',
  valueType: 'double',
  requiredAttributes: [],
  optionalAttributes: [],
});

// ── Relayer ───────────────────────────────────────────────────────────────────
// The relayer is a long-running service; levels are observable gauges read at each export.

export const RELAYER_SWEEP_COUNT = defineMetric({
  kind: 'counter',
  name: 'oxide.relayer.sweep.count',
  description: 'Deposit sweep work item checks, by outcome.',
  unit: '{sweep}',
  valueType: 'int',
  requiredAttributes: [RELAYER_OUTCOME] as const,
  optionalAttributes: [RELAYER_DEFER_REASON] as const,
});

export const RELAYER_L1_OPERATION_COUNT = defineMetric({
  kind: 'counter',
  name: 'oxide.relayer.l1_operation.count',
  description: 'L1 operation work item checks, by outcome.',
  unit: '{operation}',
  valueType: 'int',
  requiredAttributes: [RELAYER_OUTCOME] as const,
  optionalAttributes: [RELAYER_DEFER_REASON] as const,
});

export const RELAYER_WITHDRAWAL_COUNT = defineMetric({
  kind: 'counter',
  name: 'oxide.relayer.withdrawal.count',
  description: 'Withdrawal job outcomes: settled on the Outbox, or tombstoned as failed.',
  unit: '{withdrawal}',
  valueType: 'int',
  requiredAttributes: [RELAYER_OUTCOME] as const,
  optionalAttributes: [],
});

export const RELAYER_SWEEP_PENDING = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.relayer.sweep.pending',
  description: 'Deposit sweep targets currently pending, due or backed off.',
  unit: '{target}',
  valueType: 'int',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const RELAYER_L1_OPERATION_PENDING = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.relayer.l1_operation.pending',
  description: 'L1 operations currently pending, due or backed off.',
  unit: '{operation}',
  valueType: 'int',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const RELAYER_WITHDRAWAL_JOBS = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.relayer.withdrawal.jobs',
  description: 'Withdrawal jobs in the job store, by status.',
  unit: '{job}',
  valueType: 'int',
  requiredAttributes: [RELAYER_JOB_STATUS] as const,
  optionalAttributes: [],
});

export const RELAYER_WATCHER_AGE = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.relayer.watcher.age',
  description: 'Age of the most recent successful poll of a watched log stream.',
  unit: 's',
  valueType: 'double',
  requiredAttributes: [RELAYER_STREAM] as const,
  optionalAttributes: [],
});

export const RELAYER_TX_STUCK = defineMetric({
  kind: 'counter',
  name: 'oxide.relayer.tx.stuck',
  description: 'Checks that found a terminal L1 tx still occupying its nonce in the mempool.',
  unit: '{check}',
  valueType: 'int',
  requiredAttributes: [RELAYER_SUBSYSTEM] as const,
  optionalAttributes: [],
});

// Realized cost from mined receipts (gasUsed * effectiveGasPrice), including reverted txs. Cancellation
// txs are not counted.
export const RELAYER_GAS_SPENT = defineMetric({
  kind: 'counter',
  name: 'oxide.relayer.gas.spent',
  description: 'ETH spent on mined relayer L1 transactions, in whole ETH.',
  unit: '{eth}',
  valueType: 'double',
  requiredAttributes: [RELAYER_SUBSYSTEM] as const,
  optionalAttributes: [],
});

// Portal-token amounts only: deposit sweep rewards and withdrawal processor tips are both denominated in
// the portal underlying. L1 operation payouts use broadcaster-chosen tokens and stay unmetered until a
// real price oracle lands (GK-894).
export const RELAYER_TIPS_RECEIVED = defineMetric({
  kind: 'counter',
  name: 'oxide.relayer.tips.received',
  description: 'Relaying rewards received, in whole portal underlying tokens.',
  unit: '{token}',
  valueType: 'double',
  requiredAttributes: [RELAYER_SUBSYSTEM] as const,
  optionalAttributes: [],
});

export const RELAYER_ETH_BALANCE = defineMetric({
  kind: 'observable-gauge',
  name: 'oxide.relayer.eth_balance',
  description: 'ETH balance of the relayer signer, in whole ETH. Pays all relayer L1 gas.',
  unit: '{eth}',
  valueType: 'double',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const TELEMETRY_E2E_VERIFICATION = defineMetric({
  kind: 'gauge',
  name: 'oxide.telemetry.e2e_verification',
  description: 'Datapoints sent to verify the metrics pipeline end to end.',
  unit: '{datapoint}',
  valueType: 'int',
  requiredAttributes: [],
  optionalAttributes: [],
});

export const METRIC_DEFINITIONS = [
  TEE_ROUTER_REQUEST_COUNT,
  TEE_ROUTER_REQUEST_DURATION,
  TEE_ROUTER_REQUEST_ACTIVE,
  TEE_ROUTER_TARGET_ROUTABLE,
  TEE_ROUTER_DISCOVERY_AGE,
  TEE_ROUTER_DISCOVERY_FAILURE,
  TEE_ROUTER_UPSTREAM_FAILURE,
  TEE_REGISTRAR_ETH_BALANCE,
  TEE_REGISTRAR_FEE_JUICE_BALANCE,
  RELAYER_SWEEP_COUNT,
  RELAYER_L1_OPERATION_COUNT,
  RELAYER_WITHDRAWAL_COUNT,
  RELAYER_SWEEP_PENDING,
  RELAYER_L1_OPERATION_PENDING,
  RELAYER_WITHDRAWAL_JOBS,
  RELAYER_WATCHER_AGE,
  RELAYER_TX_STUCK,
  RELAYER_GAS_SPENT,
  RELAYER_TIPS_RECEIVED,
  RELAYER_ETH_BALANCE,
  TELEMETRY_E2E_VERIFICATION,
] as const;

validateRegistry(ATTRIBUTE_DEFINITIONS, METRIC_DEFINITIONS);
