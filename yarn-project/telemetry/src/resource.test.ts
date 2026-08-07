import { describe, expect, it } from '@jest/globals';

import { resolveTelemetryConfig } from './config.js';
import { buildResource } from './resource.js';

describe('buildResource', () => {
  it('sets Oxide identity and excludes process metadata', () => {
    const config = resolveTelemetryConfig(
      {
        serviceName: 'oxide-test',
        serviceVersion: '1.2.3',
        metricsEndpoint: 'http://collector:4318/v1/metrics',
        resourceAttributes: { 'deployment.environment.name': 'testnet' },
      },
      {},
    );
    const resource = buildResource(config);
    expect(resource.attributes).toMatchObject({
      'service.namespace': 'oxide',
      'service.name': 'oxide-test',
      'service.version': '1.2.3',
      'deployment.environment.name': 'testnet',
    });
    expect(resource.attributes['service.instance.id']).toEqual(expect.any(String));
    expect(resource.attributes['process.command_args']).toBeUndefined();
  });
});
