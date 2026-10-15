import { type Meter, Metrics, type TelemetryClient } from '@oxide/telemetry';

import assert from 'node:assert/strict';
import test from 'node:test';

import { RegistrarTelemetry } from './registrar_telemetry.js';

/** Records each gauge value under its metric name. */
function fakeClient() {
  const scopes: string[] = [];
  const recorded = new Map<string, number[]>();
  const meter = {
    createGauge: (definition: { name: string }) => {
      recorded.set(definition.name, []);
      return { record: (value: number) => recorded.get(definition.name)!.push(value) };
    },
  } as unknown as Meter;
  const client = {
    getMeter: (scope: string) => {
      scopes.push(scope);
      return meter;
    },
  } as unknown as TelemetryClient;
  return { client, scopes, recorded };
}

test('records the fleet scan counts on the registrar gauges', () => {
  const { client, scopes, recorded } = fakeClient();
  const telemetry = new RegistrarTelemetry(client);

  telemetry.fleetScanned({ stuckJobs: 1, expiringLeases: 2, hostsWithoutRoutableIdentity: 3 });
  telemetry.fleetScanned({ stuckJobs: 0, expiringLeases: 0, hostsWithoutRoutableIdentity: 0 });

  assert.deepEqual(scopes, ['oxide-tee-registrar']);
  assert.deepEqual(Object.fromEntries(recorded), {
    [Metrics.TEE_REGISTRAR_STUCK_JOBS.name]: [1, 0],
    [Metrics.TEE_REGISTRAR_EXPIRING_LEASES.name]: [2, 0],
    [Metrics.TEE_REGISTRAR_HOSTS_WITHOUT_ROUTABLE_IDENTITY.name]: [3, 0],
  });
});

test('records nothing until a scan completes', () => {
  const { client, recorded } = fakeClient();
  new RegistrarTelemetry(client);

  for (const values of recorded.values()) {
    assert.deepEqual(values, []);
  }
  assert.equal(recorded.size, 3);
});
