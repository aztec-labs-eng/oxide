// Cloud Map-backed view of the TEE fleet. Presence + HEALTHY here means "safe to hand out to users".
import {
  DiscoverInstancesCommand,
  type HttpInstanceSummary,
  ServiceDiscoveryClient,
} from '@aws-sdk/client-servicediscovery';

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
 * TTL-cached DiscoverInstances. Selection pools ask for the routable subset; identity resolution
 * searches every known instance (draining or unhealthy included — a stale client retrying against
 * a dying enclave gets a real connection error, not a router 404) and force-refreshes once on a
 * miss so a just-registered enclave is resolvable before the TTL lapses.
 */
export class TargetRegistry {
  private cache: TeeTarget[] = [];
  private fetchedAt = 0;
  private refreshing?: Promise<TeeTarget[]>;

  constructor(
    private readonly client: ServiceDiscoveryClient,
    private readonly namespace: string,
    private readonly service: string,
    private readonly ttlMs: number,
  ) {}

  all(): Promise<TeeTarget[]> {
    if (Date.now() - this.fetchedAt < this.ttlMs) {
      return Promise.resolve(this.cache);
    }
    return this.refresh();
  }

  async routable(): Promise<TeeTarget[]> {
    return (await this.all()).filter(t => t.healthy && !t.draining);
  }

  async resolve(teeAddress: string): Promise<TeeTarget | undefined> {
    const want = teeAddress.toLowerCase();
    const hit = (targets: TeeTarget[]): TeeTarget | undefined => targets.find(t => t.teeAddress === want);
    return hit(await this.all()) ?? hit(await this.refresh());
  }

  /** Routable-target count from the last fetch, for the metrics publisher (no extra API call). */
  lastRoutableCount(): number {
    return this.cache.filter(t => t.healthy && !t.draining).length;
  }

  /** In-flight refreshes are shared, so a burst of requests costs one DiscoverInstances call. */
  private refresh(): Promise<TeeTarget[]> {
    this.refreshing ??= this.fetchTargets().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async fetchTargets(): Promise<TeeTarget[]> {
    const { Instances } = await this.client.send(
      new DiscoverInstancesCommand({
        NamespaceName: this.namespace,
        ServiceName: this.service,
        HealthStatus: 'ALL',
        MaxResults: 1000,
      }),
    );
    // Only reached on success, so a failed call leaves the previous cache and its age intact.
    this.cache = (Instances ?? []).flatMap(instance => toTarget(instance) ?? []);
    this.fetchedAt = Date.now();
    return this.cache;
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
