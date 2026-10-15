// Registrar metrics: application code calls these methods instead of OpenTelemetry types directly.
// Methods do not throw. With no OTLP endpoint configured, recording is a no-op.
import { type Gauge, type Meter, Metrics, type TelemetryClient } from '@oxide/telemetry';

/** Counts from one successful fleet scan. */
export interface FleetScanCounts {
  stuckJobs: number;
  expiringLeases: number;
  hostsWithoutRoutableIdentity: number;
}

export class RegistrarTelemetry {
  private readonly meter: Meter;
  private readonly stuckJobs: Gauge<typeof Metrics.TEE_REGISTRAR_STUCK_JOBS>;
  private readonly expiringLeases: Gauge<typeof Metrics.TEE_REGISTRAR_EXPIRING_LEASES>;
  private readonly hostsWithoutRoutableIdentity: Gauge<typeof Metrics.TEE_REGISTRAR_HOSTS_WITHOUT_ROUTABLE_IDENTITY>;

  constructor(client: TelemetryClient) {
    this.meter = client.getMeter('oxide-tee-registrar');
    this.stuckJobs = this.meter.createGauge(Metrics.TEE_REGISTRAR_STUCK_JOBS);
    this.expiringLeases = this.meter.createGauge(Metrics.TEE_REGISTRAR_EXPIRING_LEASES);
    this.hostsWithoutRoutableIdentity = this.meter.createGauge(Metrics.TEE_REGISTRAR_HOSTS_WITHOUT_ROUTABLE_IDENTITY);
  }

  /** Call only after a successful scan: a failed scan records nothing, so the alarms see missing data. */
  fleetScanned(counts: FleetScanCounts): void {
    this.stuckJobs.record(counts.stuckJobs);
    this.expiringLeases.record(counts.expiringLeases);
    this.hostsWithoutRoutableIdentity.record(counts.hostsWithoutRoutableIdentity);
  }

  /** Reads the L1 key balance at each export. A failed read exports no datapoint. */
  observeL1Balance(readBalanceWei: () => Promise<bigint>): void {
    this.meter.createObservableGauge(Metrics.TEE_REGISTRAR_ETH_BALANCE, async result => {
      result.observe(Number(await readBalanceWei()) / 1e18);
    });
  }
}
