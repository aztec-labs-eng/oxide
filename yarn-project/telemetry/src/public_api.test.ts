import { describe, expect, it } from '@jest/globals';

import * as Attributes from './attributes.js';
import * as Metrics from './metrics.js';
import { NOOP_TELEMETRY_CLIENT } from './noop.js';

describe('public metric typing', () => {
  it('keeps no-op recording safe', () => {
    const meter = NOOP_TELEMETRY_CLIENT.getMeter('test');
    const counter = meter.createCounter(Metrics.TEE_ROUTER_REQUEST_COUNT);
    const histogram = meter.createHistogram(Metrics.TEE_ROUTER_REQUEST_DURATION);
    const active = meter.createUpDownCounter(Metrics.TEE_ROUTER_REQUEST_ACTIVE);

    counter.add(1, {
      [Attributes.HTTP_ROUTE.name]: '/rpc',
      [Attributes.HTTP_RESPONSE_STATUS_CODE.name]: 200,
      [Attributes.TEE_ROUTER_OUTCOME.name]: 'success',
    });
    histogram.record(0.25, {
      [Attributes.HTTP_ROUTE.name]: '/rpc',
      [Attributes.HTTP_RESPONSE_STATUS_CODE.name]: 200,
      [Attributes.TEE_ROUTER_OUTCOME.name]: 'success',
    });
    active.add(1, {
      [Attributes.HTTP_ROUTE.name]: '/rpc',
    });
    expect(NOOP_TELEMETRY_CLIENT.isEnabled()).toBe(false);
  });

  it('does not invoke or retain no-op observable callbacks', () => {
    let invoked = false;
    const handle = NOOP_TELEMETRY_CLIENT.getMeter('test').createObservableGauge(
      Metrics.TEE_ROUTER_TARGET_ROUTABLE,
      () => {
        invoked = true;
      },
    );
    handle.close();
    expect(invoked).toBe(false);
  });
});

if (false) {
  const meter = NOOP_TELEMETRY_CLIENT.getMeter('type-test');
  const counter = meter.createCounter(Metrics.TEE_ROUTER_REQUEST_COUNT);

  // @ts-expect-error A histogram definition cannot create a counter.
  meter.createCounter(Metrics.TEE_ROUTER_REQUEST_DURATION);
  // @ts-expect-error Consumers cannot construct unregistered metric definitions.
  meter.createCounter({
    kind: 'counter',
    name: 'oxide.test.unregistered.count',
    description: 'Unregistered count.',
    unit: '{item}',
    valueType: 'int',
    requiredAttributes: [],
    optionalAttributes: [],
  });
  // @ts-expect-error Required attributes cannot be omitted.
  counter.add(1);
  counter.add(1, {
    // @ts-expect-error Route values remain narrow and cannot contain raw paths.
    [Attributes.HTTP_ROUTE.name]: '/users/123',
    [Attributes.HTTP_RESPONSE_STATUS_CODE.name]: 200,
    [Attributes.TEE_ROUTER_OUTCOME.name]: 'success',
  });
  counter.add(1, {
    [Attributes.HTTP_ROUTE.name]: '/rpc',
    [Attributes.HTTP_RESPONSE_STATUS_CODE.name]: 200,
    [Attributes.TEE_ROUTER_OUTCOME.name]: 'success',
    // @ts-expect-error Extra metric attributes are rejected.
    ['request_id']: 'secret',
  });
}
