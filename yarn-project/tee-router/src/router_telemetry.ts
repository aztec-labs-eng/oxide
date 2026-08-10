// Owns every tee-router OTel instrument (the per-component metrics-class pattern), so the routing
// code records through a handful of methods and never touches OTel or registry types. All methods are
// fire-and-forget: @oxide/telemetry contains failures, and without a configured endpoint every
// instrument is a no-op.
import { Attributes, type Counter, type Histogram, type Meter, Metrics, type TelemetryClient } from '@oxide/telemetry';

export type RouterRoute = NonNullable<(typeof Attributes.HTTP_ROUTE)['_value']>;
export type RouterOutcome = NonNullable<(typeof Attributes.TEE_ROUTER_OUTCOME)['_value']>;
export type DiscoveryFailureKind = NonNullable<(typeof Attributes.TEE_ROUTER_DISCOVERY_FAILURE_KIND)['_value']>;
export type UpstreamFailureKind = NonNullable<(typeof Attributes.TEE_ROUTER_UPSTREAM_FAILURE_KIND)['_value']>;

/** How one request ended. handle() records exactly one of these per request. */
export interface RequestResult {
  route: RouterRoute;
  status: number;
  outcome: RouterOutcome;
}

export class RouterTelemetry {
  private readonly meter: Meter;
  private readonly requestCount: Counter<typeof Metrics.TEE_ROUTER_REQUEST_COUNT>;
  private readonly requestDuration: Histogram<typeof Metrics.TEE_ROUTER_REQUEST_DURATION>;
  private readonly discoveryFailure: Counter<typeof Metrics.TEE_ROUTER_DISCOVERY_FAILURE>;
  private readonly upstreamFailure: Counter<typeof Metrics.TEE_ROUTER_UPSTREAM_FAILURE>;
  /** Only /rpc requests count; the observable gauge reads the current level at each export. */
  private activeRequests = 0;

  constructor(client: TelemetryClient) {
    this.meter = client.getMeter('oxide-tee-router');
    this.requestCount = this.meter.createCounter(Metrics.TEE_ROUTER_REQUEST_COUNT);
    this.requestDuration = this.meter.createHistogram(Metrics.TEE_ROUTER_REQUEST_DURATION);
    this.discoveryFailure = this.meter.createCounter(Metrics.TEE_ROUTER_DISCOVERY_FAILURE);
    this.upstreamFailure = this.meter.createCounter(Metrics.TEE_ROUTER_UPSTREAM_FAILURE);
    this.meter.createObservableGauge(Metrics.TEE_ROUTER_REQUEST_ACTIVE, result => result.observe(this.activeRequests));
  }

  /** Registers the fleet-view gauges. Separate from the constructor because the registry is
   *  constructed with this adapter (for discovery-failure counting), so neither can own the other. */
  observeFleet(fleet: { routable(): unknown[]; ageMs(): number }): void {
    this.meter.createObservableGauge(Metrics.TEE_ROUTER_TARGET_ROUTABLE, result =>
      result.observe(fleet.routable().length),
    );
    this.meter.createObservableGauge(Metrics.TEE_ROUTER_DISCOVERY_AGE, result => result.observe(fleet.ageMs() / 1000));
  }

  requestStarted(route: RouterRoute): void {
    if (route === '/rpc') {
      this.activeRequests++;
    }
  }

  requestCompleted(result: RequestResult, durationSeconds: number): void {
    if (result.route === '/rpc') {
      this.activeRequests--;
    }
    const attributes = {
      [Attributes.HTTP_ROUTE.name]: result.route,
      [Attributes.HTTP_RESPONSE_STATUS_CODE.name]: result.status,
      [Attributes.TEE_ROUTER_OUTCOME.name]: result.outcome,
    };
    this.requestCount.add(1, attributes);
    this.requestDuration.record(durationSeconds, attributes);
  }

  discoveryFailed(kind: DiscoveryFailureKind, count = 1): void {
    if (count > 0) {
      this.discoveryFailure.add(count, { [Attributes.TEE_ROUTER_DISCOVERY_FAILURE_KIND.name]: kind });
    }
  }

  upstreamFailed(kind: UpstreamFailureKind): void {
    this.upstreamFailure.add(1, { [Attributes.TEE_ROUTER_UPSTREAM_FAILURE_KIND.name]: kind });
  }
}
