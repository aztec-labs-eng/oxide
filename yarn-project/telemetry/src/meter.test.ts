import { createLogger } from '@aztec/foundation/log';

import { describe, expect, it, jest } from '@jest/globals';

import { HTTP_RESPONSE_STATUS_CODE, HTTP_ROUTE, TEE_ROUTER_OUTCOME } from './attributes.js';
import { MeasurementValidator } from './meter.js';
import { TEE_ROUTER_REQUEST_COUNT } from './metrics.js';

const VALID_ATTRIBUTES = {
  [HTTP_ROUTE.name]: '/rpc',
  [HTTP_RESPONSE_STATUS_CODE.name]: 200,
  [TEE_ROUTER_OUTCOME.name]: 'success',
} as const;

describe('MeasurementValidator', () => {
  it('accepts valid measurements', () => {
    const validator = new MeasurementValidator(createLogger('oxide:telemetry:test'));
    expect(validator.sanitize(TEE_ROUTER_REQUEST_COUNT, 1, VALID_ATTRIBUTES)).toEqual(VALID_ATTRIBUTES);
  });

  it('drops missing, unknown, invalid, and non-integer measurements without raw values in diagnostics', () => {
    const logger = createLogger('oxide:telemetry:test');
    const warning = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const validator = new MeasurementValidator(logger);

    expect(validator.sanitize(TEE_ROUTER_REQUEST_COUNT, 1, {} as never)).toBeUndefined();
    expect(
      validator.sanitize(TEE_ROUTER_REQUEST_COUNT, 1, { ...VALID_ATTRIBUTES, ['request_id']: 'secret' } as never),
    ).toBeUndefined();
    expect(
      validator.sanitize(TEE_ROUTER_REQUEST_COUNT, 1, {
        ...VALID_ATTRIBUTES,
        [HTTP_RESPONSE_STATUS_CODE.name]: 999,
      } as never),
    ).toBeUndefined();
    expect(validator.sanitize(TEE_ROUTER_REQUEST_COUNT, 1.5, VALID_ATTRIBUTES)).toBeUndefined();
    expect(validator.sanitize(TEE_ROUTER_REQUEST_COUNT, -1, VALID_ATTRIBUTES)).toBeUndefined();

    expect(JSON.stringify(warning.mock.calls)).not.toContain('secret');
    warning.mockRestore();
  });

  it('rate-limits repeated diagnostics', () => {
    const logger = createLogger('oxide:telemetry:test');
    const warning = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const validator = new MeasurementValidator(logger);
    validator.sanitize(TEE_ROUTER_REQUEST_COUNT, 1, {} as never);
    validator.sanitize(TEE_ROUTER_REQUEST_COUNT, 1, {} as never);
    expect(warning).toHaveBeenCalledTimes(1);
    warning.mockRestore();
  });
});
