import {
  ATTRIBUTE_DEFINITIONS,
  HTTP_RESPONSE_STATUS_CODE,
  HTTP_ROUTE,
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

// Tthe registrar is a short-lived Lambda that reads each balance once per run and flushes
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
  TELEMETRY_E2E_VERIFICATION,
] as const;

validateRegistry(ATTRIBUTE_DEFINITIONS, METRIC_DEFINITIONS);
