// A production `AztecNode` JSON-RPC client instrumented at the HTTP transport layer. Because the
// json-rpc client batches calls made in the same event-loop tick into one HTTP request, counting at
// this layer distinguishes logical RPC calls from actual network round trips — the numbers PXE-level
// stats can't see. It can also inject artificial latency per round trip to model a distant node.
import { type AztecNode, createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { defaultFetch } from '@aztec-labs/foundation/json-rpc/client';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';

/** One HTTP request to the node: a batch of one or more JSON-RPC calls. */
export interface RpcRoundTrip {
  /** Section active when the request started. */
  section: string;
  /** JSON-RPC method of each call in the batch, without the `aztec_` namespace prefix. */
  methods: string[];
  /** ms since the client was constructed, taken when the request started (before injected latency). */
  startMs: number;
  /** Wall time of the request, injected latency included. */
  durationMs: number;
  injectedLatencyMs: number;
}

/** Aggregated transport traffic for one section. */
export interface SectionRpcStats {
  section: string;
  /** HTTP requests — what a remote node deployment pays latency for. */
  roundTrips: number;
  /** JSON-RPC calls carried by those requests. */
  rpcCalls: number;
  /** Call count per method. */
  perMethod: Record<string, number>;
  /** Sum of round-trip wall times. Overlapping (parallel) requests are not deduplicated. */
  totalMs: number;
  /** Total artificial latency injected. */
  injectedLatencyMs: number;
}

export class InstrumentedNodeClient {
  /** Production JSON-RPC client; every call it makes is recorded by this instance. */
  readonly node: AztecNode;
  readonly roundTrips: RpcRoundTrip[] = [];
  private latencyMs = 0;
  private section = 'setup';
  private readonly epoch = new Timer();

  constructor(url: string, batchWindowMS = 0) {
    // `defaultFetch` (no retries) keeps counts exact; against the in-process test server nothing
    // should need retrying. The latency is injected once per round trip, before the request goes
    // out, which models added network RTT for the whole batch.
    const fetch: typeof defaultFetch = async (host, body, extraHeaders, noRetry) => {
      const record: RpcRoundTrip = {
        section: this.section,
        methods: (Array.isArray(body) ? body : [body]).map(call =>
          String((call as { method?: string }).method ?? 'unknown').replace(/^aztec_/, ''),
        ),
        startMs: this.epoch.ms(),
        durationMs: 0,
        injectedLatencyMs: this.latencyMs,
      };
      if (record.injectedLatencyMs > 0) {
        await sleep(record.injectedLatencyMs);
      }
      try {
        return await defaultFetch(host, body, extraHeaders, noRetry);
      } finally {
        record.durationMs = this.epoch.ms() - record.startMs;
        this.roundTrips.push(record);
      }
    };
    this.node = createAztecNodeClient(url, { versions: {}, fetch, batchWindowMS });
  }

  /** Attribute subsequent round trips to `section` (by request start time). */
  beginSection(section: string): void {
    this.section = section;
  }

  /** Current time on the same clock as {@link RpcRoundTrip.startMs}. */
  nowMs(): number {
    return this.epoch.ms();
  }

  /** Artificial latency added to every subsequent round trip. */
  setLatency(latencyMs: number): void {
    this.latencyMs = latencyMs;
  }

  statsFor(section: string): SectionRpcStats {
    const stats: SectionRpcStats = {
      section,
      roundTrips: 0,
      rpcCalls: 0,
      perMethod: {},
      totalMs: 0,
      injectedLatencyMs: 0,
    };
    for (const rt of this.roundTrips) {
      if (rt.section !== section) {
        continue;
      }
      stats.roundTrips++;
      stats.rpcCalls += rt.methods.length;
      stats.totalMs += rt.durationMs;
      stats.injectedLatencyMs += rt.injectedLatencyMs;
      for (const method of rt.methods) {
        stats.perMethod[method] = (stats.perMethod[method] ?? 0) + 1;
      }
    }
    return stats;
  }

  roundTripsFor(section: string): RpcRoundTrip[] {
    return this.roundTrips.filter(rt => rt.section === section);
  }
}
