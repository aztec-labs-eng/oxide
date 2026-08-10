// Cloud Map-backed view of the TEE fleet. Presence + HEALTHY here means "safe to hand out to users".
import { createLogger } from '@aztec/foundation/log';

import {
  DiscoverInstancesCommand,
  type HttpInstanceSummary,
  ServiceDiscoveryClient,
} from '@aws-sdk/client-servicediscovery';

import type { RouterTelemetry } from './router_telemetry.js';

const log = createLogger('oxide:tee-router:discovery');

/** Custom attributes: the registrar writes the identity at admission, the drain agent sets DRAINING. */
export const ATTR_TEE_ADDRESS = 'TEE_ADDRESS';
export const ATTR_DRAINING = 'DRAINING';

export interface TeeTarget {
  /** Lowercase 0x eth address derived from the enclave's attested secp256k1 pubkey. */
  teeAddress: string;
  ip: string;
  port: number;
  healthy: boolean;
  /** Set by the termination-hook drain agent: excluded from selection, still resolvable by id. */
  draining: boolean;
}

/**
 * Polled snapshot of the fleet. Reads are synchronous and never call AWS, so a discovery outage or
 * throttle cannot reach request handling, and no request can trigger an API call.
 *
 * The cost is that an enclave registered less than one interval ago is still invisible. Clients
 * recover unaided: an unknown identity answers 404 tee-unknown, which drives a re-pin against a
 * fresh attestation.
 */
export class TargetRegistry {
  private targets: TeeTarget[] = [];
  private lastSuccessAt = 0;
  private readonly createdAt = Date.now();
  private failures = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly client: ServiceDiscoveryClient,
    private readonly namespace: string,
    private readonly service: string,
    private readonly intervalMs: number,
    private readonly telemetry?: RouterTelemetry,
  ) {}

  /** Fetches once, then polls. Never rejects: a failed first fetch leaves the registry unready. */
  async start(): Promise<void> {
    await this.tick();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** True once a fetch has succeeded. Stays true through later failures — serving a stale view beats
   *  refusing to route over a Cloud Map blip. */
  ready(): boolean {
    return this.lastSuccessAt > 0;
  }

  /** How long since the view was last good, measured from startup if it never was. The only symptom
   *  of stuck discovery, so alarm on it. */
  ageMs(): number {
    return Date.now() - (this.lastSuccessAt || this.createdAt);
  }

  all(): TeeTarget[] {
    return this.targets;
  }

  routable(): TeeTarget[] {
    return this.targets.filter(t => t.healthy && !t.draining);
  }

  /** Finds draining and unhealthy instances too: a sealed request only decrypts on the enclave it was
   *  sealed for, so a dying one stays addressable for its grace window. */
  resolve(teeAddress: string): TeeTarget | undefined {
    const want = teeAddress.toLowerCase();
    return this.targets.find(t => t.teeAddress === want);
  }

  private async tick(): Promise<void> {
    try {
      await this.fetchTargets();
      if (this.failures > 0) {
        // Recovery is this log plus the discovery-age gauge returning to normal; no dedicated metric.
        log.info(`discovery recovered`, { failures: this.failures });
        this.failures = 0;
      }
    } catch (err) {
      this.failures++;
      this.telemetry?.discoveryFailed('cloud_map_error');
      // Every failure until the first success (nothing is served yet), then only the start of a streak.
      if (!this.ready() || this.failures === 1) {
        log.error(`discovery failed`, err, { failures: this.failures });
      }
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) {
      return;
    }
    // setTimeout rather than setInterval: a fetch slower than the interval must not overlap the next.
    this.timer = setTimeout(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  private async fetchTargets(): Promise<void> {
    const { Instances } = await this.client.send(
      new DiscoverInstancesCommand({
        NamespaceName: this.namespace,
        ServiceName: this.service,
        HealthStatus: 'ALL',
        MaxResults: 1000,
      }),
    );
    // Assigned only on success, so a failed fetch keeps the previous snapshot and its age.
    const instances = Instances ?? [];
    const targets = instances.flatMap(instance => toTarget(instance) ?? []);
    // One aggregate count is enough: the metric has a single invalid_instance category.
    this.telemetry?.discoveryFailed('invalid_instance', instances.length - targets.length);
    this.targets = targets;
    this.lastSuccessAt = Date.now();
  }
}

/**
 * A Cloud Map instance is routable only once it carries an identity, an address and a port. The
 * registrar writes all three at admission, so anything missing one was not admitted by us; dropping it
 * beats inventing a port and forwarding sealed calls at a socket nothing listens on.
 */
function toTarget(instance: HttpInstanceSummary): TeeTarget | undefined {
  const attrs = instance.Attributes ?? {};
  const teeAddress = attrs[ATTR_TEE_ADDRESS]?.toLowerCase();
  const ip = attrs.AWS_INSTANCE_IPV4;
  const port = Number(attrs.AWS_INSTANCE_PORT);
  if (!teeAddress || !ip || !Number.isInteger(port) || port <= 0) {
    return undefined;
  }
  return {
    teeAddress,
    ip,
    port,
    healthy: instance.HealthStatus === 'HEALTHY',
    draining: attrs[ATTR_DRAINING] === 'true',
  };
}
