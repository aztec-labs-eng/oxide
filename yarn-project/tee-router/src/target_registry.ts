// A bounded, polled view of the registrar-owned DynamoDB identity leases.
import { createLogger } from '@aztec-labs/foundation/log';

import { type AttributeValue, type DynamoDBClient, ScanCommand } from '@aws-sdk/client-dynamodb';

import type { RouterTelemetry } from './router_telemetry.js';

const log = createLogger('oxide:tee-router:discovery');
const ADDRESS = /^0x[0-9a-f]{40}$/;
const INSTANCE = /^i-[0-9a-f]+$/;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export interface TeeTarget {
  teeAddress: string;
  instanceId: string;
  bootGeneration: string;
  releaseId: string;
  ip: string;
  port: number;
  status: 'READY' | 'DRAINING';
  leaseExpiresAt: number;
  drainDeadlineAt?: number;
}

function stringOf(item: Record<string, AttributeValue>, key: string): string | undefined {
  return item[key]?.S;
}

function numberOf(item: Record<string, AttributeValue>, key: string): number | undefined {
  const raw = item[key]?.N;
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Malformed or partial records are never candidates for routing. */
export function parseTarget(item: Record<string, AttributeValue>): TeeTarget | undefined {
  const teeAddress = stringOf(item, 'TeeAddress');
  const instanceId = stringOf(item, 'InstanceId');
  const bootGeneration = stringOf(item, 'BootGeneration');
  const releaseId = stringOf(item, 'ReleaseId');
  const ip = stringOf(item, 'Ip');
  const port = numberOf(item, 'Port');
  const status = stringOf(item, 'Status');
  const leaseExpiresAt = numberOf(item, 'LeaseExpiresAt');
  const drainDeadlineAt = numberOf(item, 'DrainDeadlineAt');
  const octets = ip && IPV4.test(ip) ? ip.split('.').map(Number) : [];
  if (
    !teeAddress ||
    !ADDRESS.test(teeAddress) ||
    !instanceId ||
    !INSTANCE.test(instanceId) ||
    !bootGeneration ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(bootGeneration) ||
    !releaseId ||
    !/^[a-z0-9][a-z0-9-]{2,30}$/.test(releaseId) ||
    octets.length !== 4 ||
    octets.some(octet => octet > 255) ||
    port === undefined ||
    port < 1 ||
    port > 65535 ||
    (status !== 'READY' && status !== 'DRAINING') ||
    leaseExpiresAt === undefined ||
    leaseExpiresAt <= 0 ||
    (status === 'DRAINING' && (drainDeadlineAt === undefined || drainDeadlineAt <= 0)) ||
    (status === 'READY' && drainDeadlineAt !== undefined)
  ) {
    return undefined;
  }
  return {
    teeAddress,
    instanceId,
    bootGeneration,
    releaseId,
    ip: ip!,
    port,
    status,
    leaseExpiresAt,
    ...(drainDeadlineAt === undefined ? {} : { drainDeadlineAt }),
  };
}

export class TargetRegistry {
  private targets: TeeTarget[] = [];
  private lastSuccessAt?: number;
  private readonly createdAt: number;
  private failures = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly client: DynamoDBClient,
    private readonly table: string,
    private readonly intervalMs: number,
    private readonly maxViewAgeMs: number,
    private readonly telemetry?: RouterTelemetry,
    private readonly now: () => number = Date.now,
  ) {
    if (intervalMs < 1 || maxViewAgeMs < intervalMs) throw new Error('invalid registry poll/view intervals');
    this.createdAt = now();
  }

  async start(): Promise<void> {
    await this.tick();
  }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** Also gates /health and /rpc when polling has missed its freshness bound. */
  ready(): boolean {
    return this.lastSuccessAt !== undefined && this.now() - this.lastSuccessAt < this.maxViewAgeMs;
  }

  ageMs(): number {
    return Math.max(0, this.now() - (this.lastSuccessAt ?? this.createdAt));
  }
  all(): TeeTarget[] {
    return this.ready() ? this.targets.filter(target => this.live(target)) : [];
  }
  routable(): TeeTarget[] {
    return this.all().filter(target => target.status === 'READY');
  }

  /** Pinned traffic may use the exact live identity while it is draining. */
  resolve(teeAddress: string): TeeTarget | undefined {
    if (!this.ready()) return undefined;
    return this.targets.find(target => target.teeAddress === teeAddress.toLowerCase() && this.live(target));
  }

  private live(target: TeeTarget): boolean {
    const now = this.now();
    return (
      target.leaseExpiresAt > now &&
      (target.status === 'READY' || (target.drainDeadlineAt !== undefined && target.drainDeadlineAt > now))
    );
  }

  private async tick(): Promise<void> {
    try {
      await this.refresh();
      if (this.failures) log.info('discovery recovered', { failures: this.failures });
      this.failures = 0;
    } catch (err) {
      this.failures++;
      this.telemetry?.discoveryFailed('dynamodb_error');
      if (this.failures === 1) log.error('discovery failed', err);
    }
    if (!this.stopped) {
      this.timer = setTimeout(() => void this.tick(), this.intervalMs);
      this.timer.unref();
    }
  }

  /** Exposed for deterministic tests and a manual operator refresh. */
  async refresh(): Promise<void> {
    const startedAt = this.now();
    const targets: TeeTarget[] = [];
    let cursor: Record<string, AttributeValue> | undefined;
    do {
      const page = await this.client.send(
        new ScanCommand({
          TableName: this.table,
          ConsistentRead: true,
          ExclusiveStartKey: cursor,
        }),
      );
      const items = page.Items ?? [];
      const parsed = items.flatMap(item => parseTarget(item) ?? []);
      this.telemetry?.discoveryFailed('invalid_instance', items.length - parsed.length);
      targets.push(...parsed);
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    // Commit a complete scan only. A failed later page cannot turn partial data into a fleet view.
    // A strongly consistent scan is item-consistent, not a table snapshot. If a key appears twice
    // across pages during a concurrent write, fail that identity closed for this poll.
    const counts = new Map<string, number>();
    for (const target of targets) counts.set(target.teeAddress, (counts.get(target.teeAddress) ?? 0) + 1);
    this.targets = targets.filter(target => counts.get(target.teeAddress) === 1);
    // Age from scan start: a slow multi-page scan must not look fresh at completion.
    this.lastSuccessAt = startedAt;
  }
}
