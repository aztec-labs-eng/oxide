import { defineAttribute } from './metric_definition.js';

export const HTTP_REQUEST_METHOD = defineAttribute({
  name: 'http.request.method',
  description: 'Normalized HTTP request method.',
  valueType: 'string',
  allowedValues: ['GET', 'POST', 'OPTIONS', 'other'] as const,
  privacy: 'A fixed protocol enum; it contains no request or user identifiers.',
});

export const HTTP_ROUTE = defineAttribute({
  name: 'http.route',
  description: 'Normalized route template handled by an Oxide service.',
  valueType: 'string',
  allowedValues: ['/rpc', '/health', 'other'] as const,
  privacy: 'Only reviewed route templates are allowed; raw paths and query strings are excluded.',
});

export const HTTP_RESPONSE_STATUS_CODE = defineAttribute({
  name: 'http.response.status_code',
  description: 'HTTP response status code.',
  valueType: 'number',
  validate: value => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599,
  cardinalityLimit: 500,
  privacy: 'The bounded HTTP status code domain contains no private data.',
});

export const TEE_ROUTER_OUTCOME = defineAttribute({
  name: 'oxide.tee_router.outcome',
  description: 'Normalized outcome of a tee-router request.',
  valueType: 'string',
  allowedValues: [
    'success',
    'tee_unknown',
    'no_tee_routable',
    'tee_unreachable',
    'request_too_large',
    'budget_denied',
    'client_aborted',
    'invalid_request',
    'internal_error',
  ] as const,
  privacy: 'A fixed operational enum; target identifiers and error messages are excluded.',
});

export const TEE_ROUTER_DISCOVERY_FAILURE_KIND = defineAttribute({
  name: 'oxide.tee_router.discovery_failure.kind',
  description: 'Normalized category of target discovery failure.',
  valueType: 'string',
  allowedValues: ['cloud_map_error', 'invalid_instance'] as const,
  privacy: 'A fixed failure enum; AWS responses and target identifiers are excluded.',
});

export const TEE_ROUTER_UPSTREAM_FAILURE_KIND = defineAttribute({
  name: 'oxide.tee_router.upstream_failure.kind',
  description: 'Normalized category of upstream proxy failure.',
  valueType: 'string',
  allowedValues: [
    'connect_timeout',
    'request_timeout',
    'connection_error',
    'request_too_large',
    'stream_error',
  ] as const,
  privacy: 'A fixed failure enum; upstream addresses, TEE identities, and error messages are excluded.',
});

export const ATTRIBUTE_DEFINITIONS = [
  HTTP_REQUEST_METHOD,
  HTTP_ROUTE,
  HTTP_RESPONSE_STATUS_CODE,
  TEE_ROUTER_OUTCOME,
  TEE_ROUTER_DISCOVERY_FAILURE_KIND,
  TEE_ROUTER_UPSTREAM_FAILURE_KIND,
] as const;
