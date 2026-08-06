import { ConditionalCheckFailedException, type DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';

export type ReserveResult =
  | { allowed: true; settle: (actualBytes: number) => void }
  | { allowed: false; retryAfterSeconds: number };

/**
 * Fleet-wide per-IP ingress byte budget: one DynamoDB item per (IP, window), debited with a
 * conditional ADD. Reserving the declared size up front closes the hole where concurrent requests all
 * pass a read-then-check; `settle` refunds what never arrived and skips the write when the counts
 * match, so an honest request costs one write. Fixed windows admit up to 2x the budget across a
 * boundary — accepted, this is DoS mitigation, not metering.
 *
 * A conditional failure denies; any other store error fails OPEN, so the budget never couples fleet
 * availability to DynamoDB. The deny cache refuses locally what cannot fit the last known headroom —
 * it only ever denies (admits always hit DynamoDB), and an entry costs its IP a window's budget of
 * real traffic first, so growth is bounded.
 */
export class ByteBudget {
  private readonly denyCache = new Map<string, { window: number; remainingBytes: number }>();
  private failures = 0;

  constructor(
    private readonly client: DynamoDBClient,
    private readonly table: string,
    private limitBytes: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Applies to the next reserve. */
  setLimitBytes(bytes: number): void {
    this.limitBytes = bytes;
  }

  /** Spends `bytes` from `ip`'s current window, or refuses with the seconds until a full window. */
  async reserve(ip: string, bytes: number): Promise<ReserveResult> {
    const budget = this.limitBytes;
    const now = this.now();
    const window = Math.floor(now / this.windowMs);
    const retryAfterSeconds = Math.max(1, Math.ceil(((window + 1) * this.windowMs - now) / 1000));
    const denied = { allowed: false as const, retryAfterSeconds };

    // The condition admits any size onto a fresh item, so oversize is refused here.
    if (bytes > budget) {
      return denied;
    }

    const cached = this.denyCache.get(ip);
    if (cached && cached.window !== window) {
      this.denyCache.delete(ip);
    } else if (cached && bytes > cached.remainingBytes) {
      return denied;
    }

    const key = `${ip}#${window}`;
    const expiry = Math.ceil(((window + 2) * this.windowMs) / 1000);
    try {
      await this.client.send(
        new UpdateItemCommand({
          TableName: this.table,
          Key: { IpWindow: { S: key } },
          UpdateExpression: 'ADD UsedBytes :bytes SET ExpiresAt = if_not_exists(ExpiresAt, :expiry)',
          // `:headroom` is budget - bytes, so this reads "used + bytes <= budget".
          ConditionExpression: 'attribute_not_exists(UsedBytes) OR UsedBytes <= :headroom',
          ExpressionAttributeValues: {
            ':bytes': { N: String(bytes) },
            ':headroom': { N: String(budget - bytes) },
            ':expiry': { N: String(expiry) },
          },
          // The old item rides back on the refusal, so the deny cache learns the headroom for free.
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
      this.failures = 0;
      return { allowed: true, settle: actualBytes => this.settle(key, expiry, bytes, actualBytes) };
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        this.failures = 0;
        const used = Number(err.Item?.UsedBytes?.N);
        if (Number.isFinite(used)) {
          this.denyCache.set(ip, { window, remainingBytes: Math.max(0, budget - used) });
        }
        return denied;
      }
      this.logFailure('reserve', err);
      return { allowed: true, settle: () => {} };
    }
  }

  /** Fire-and-forget correction, targeting the window the reserve debited even if the clock has since
   *  crossed into the next one. A lost refund over-counts — the conservative direction. */
  private settle(key: string, expiry: number, reservedBytes: number, actualBytes: number): void {
    const delta = actualBytes - reservedBytes;
    if (delta === 0) {
      return;
    }
    void this.client
      .send(
        new UpdateItemCommand({
          TableName: this.table,
          Key: { IpWindow: { S: key } },
          // Re-assert the TTL: an ADD after TTL deletion would otherwise recreate the item immortal.
          UpdateExpression: 'ADD UsedBytes :delta SET ExpiresAt = if_not_exists(ExpiresAt, :expiry)',
          ExpressionAttributeValues: { ':delta': { N: String(delta) }, ':expiry': { N: String(expiry) } },
        }),
      )
      .catch(err => this.logFailure('settle', err));
  }

  /** First failure of a streak only; an outage at request rate must not spam. */
  private logFailure(op: string, err: unknown): void {
    this.failures++;
    if (this.failures === 1) {
      console.error(`[oxide-tee router] ip budget ${op} failed (fail-open):`, err);
    }
  }
}
