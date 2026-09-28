import { Attributes, type Counter, type Histogram, Metrics, type TelemetryClient } from '@oxide/telemetry';

export type AccountServiceOperation = NonNullable<(typeof Attributes.ACCOUNT_SERVICE_OPERATION)['_value']>;
export type AccountServiceOutcome = NonNullable<(typeof Attributes.ACCOUNT_SERVICE_OUTCOME)['_value']>;

/** Account service metrics. Methods do not throw, and with no OTLP endpoint they record nothing. */
export class AccountServiceTelemetry {
  private readonly requestCount: Counter<typeof Metrics.ACCOUNT_SERVICE_REQUEST_COUNT>;
  private readonly requestDuration: Histogram<typeof Metrics.ACCOUNT_SERVICE_REQUEST_DURATION>;

  constructor(client: TelemetryClient) {
    const meter = client.getMeter('oxide-account-service');
    this.requestCount = meter.createCounter(Metrics.ACCOUNT_SERVICE_REQUEST_COUNT);
    this.requestDuration = meter.createHistogram(Metrics.ACCOUNT_SERVICE_REQUEST_DURATION);
  }

  requestCompleted(operation: AccountServiceOperation, outcome: AccountServiceOutcome, durationSeconds: number): void {
    const attributes = {
      [Attributes.ACCOUNT_SERVICE_OPERATION.name]: operation,
      [Attributes.ACCOUNT_SERVICE_OUTCOME.name]: outcome,
    };
    this.requestCount.add(1, attributes);
    this.requestDuration.record(durationSeconds, attributes);
  }
}
