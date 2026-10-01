import { TEE_ID_HEADER } from '@oxide/oxide-client/enclave_transport.js';
import { decodeResponseEnvelope } from '@oxide/oxide-lib/codec.js';
import { FrameReader } from '@oxide/oxide-lib/framing.js';

import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

export interface StepSpec {
  rate: number;
  durationSec: number;
}

/**
 * Verdict per response. The proxy returns HTTP 200 even for enclave-level failures and validation errors come back
 * HPKE-sealed, so only decrypting distinguishes `ok` from `inner-error` (the latter = fabricated input rejected).
 */
export type Verdict = 'ok' | 'inner-error' | 'outer-error' | 'http-error' | 'timeout' | 'transport-error';

export interface PreparedRequest {
  body: Buffer;
  open: (ciphertext: Buffer) => Promise<Buffer>;
  /** Enclave eth address the request was sealed for, so a fleet router pins it there. */
  teeAddress?: string;
}

interface Sample {
  latencyMs: number;
  latenessMs: number;
  verdict: Verdict;
}

export interface StepResult {
  rate: number;
  durationSec: number;
  offered: number;
  completed: number;
  shed: number;
  verdicts: Partial<Record<Verdict, number>>;
  latencyMs: { mean: number; p50: number; p90: number; p99: number; max: number };
  /** Scheduler lateness (intended vs actual send time): driver-side lag, not enclave latency. */
  latenessMs: { p99: number; max: number };
  errorSamples: string[];
}

const MAX_ERROR_SAMPLES = 5;

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function summarize(step: StepSpec, samples: Sample[], shed: number, errorSamples: string[]): StepResult {
  const latencies = samples.map(s => s.latencyMs).sort((a, b) => a - b);
  const lateness = samples.map(s => s.latenessMs).sort((a, b) => a - b);
  const verdicts: Partial<Record<Verdict, number>> = {};
  for (const s of samples) {
    verdicts[s.verdict] = (verdicts[s.verdict] ?? 0) + 1;
  }
  return {
    rate: step.rate,
    durationSec: step.durationSec,
    offered: Math.floor(step.rate * step.durationSec),
    completed: samples.length,
    shed,
    verdicts,
    latencyMs: {
      mean: latencies.reduce((a, b) => a + b, 0) / (latencies.length || 1),
      p50: percentile(latencies, 0.5),
      p90: percentile(latencies, 0.9),
      p99: percentile(latencies, 0.99),
      max: latencies[latencies.length - 1] ?? 0,
    },
    latenessMs: { p99: percentile(lateness, 0.99), max: lateness[lateness.length - 1] ?? 0 },
    errorSamples,
  };
}

export async function classify(
  status: number,
  body: Buffer,
  open: PreparedRequest['open'],
): Promise<{ verdict: Verdict; error?: string }> {
  if (status !== 200) {
    return { verdict: 'http-error', error: `HTTP ${status}: ${body.toString('utf8').slice(0, 200)}` };
  }
  let frame: Buffer | undefined;
  try {
    [frame] = new FrameReader().push(body);
  } catch (err) {
    return { verdict: 'transport-error', error: String(err) };
  }
  if (!frame) {
    return { verdict: 'transport-error', error: 'response body has no complete frame' };
  }
  try {
    const env = await decodeResponseEnvelope(frame.toString('utf8'));
    if (env.kind === 'error') {
      return { verdict: 'outer-error', error: env.error };
    }
    if (env.kind !== 'encrypted') {
      return { verdict: 'outer-error', error: 'plaintext response to an encrypted request' };
    }
    const inner = await decodeResponseEnvelope((await open(env.ciphertext)).toString('utf8'));
    if (inner.kind === 'error') {
      return { verdict: 'inner-error', error: inner.error };
    }
    if (inner.kind !== 'plaintext') {
      return { verdict: 'inner-error', error: 'nested encrypted response' };
    }
    return { verdict: 'ok' };
  } catch (err) {
    return { verdict: 'transport-error', error: String(err) };
  }
}

/** Keeps up to `depth` requests assembled+sealed ahead of the scheduler so send times don't absorb prepare cost. */
class PrepareQueue {
  private queue: PreparedRequest[] = [];
  private waiting: ((r: PreparedRequest) => void)[] = [];
  private stopped = false;

  constructor(
    private readonly prepare: () => Promise<PreparedRequest>,
    private readonly depth: number,
  ) {
    void this.pump();
  }

  private async pump(): Promise<void> {
    while (!this.stopped) {
      if (this.queue.length >= this.depth && this.waiting.length === 0) {
        await sleep(1);
        continue;
      }
      const req = await this.prepare();
      const waiter = this.waiting.shift();
      if (waiter) {
        waiter(req);
      } else {
        this.queue.push(req);
      }
    }
  }

  take(): Promise<PreparedRequest> {
    const req = this.queue.shift();
    return req ? Promise.resolve(req) : new Promise(resolve => this.waiting.push(resolve));
  }

  stop(): void {
    this.stopped = true;
  }
}

export interface RunOptions {
  url: string;
  steps: StepSpec[];
  warmupSec: number;
  timeoutMs: number;
  maxInFlight: number;
  prepareDepth: number;
  prepare: () => Promise<PreparedRequest>;
  log: (msg: string) => void;
}

/**
 * Open-loop load run: requests fire at the target arrival rate regardless of completions (up to `maxInFlight`,
 * beyond which arrivals are shed and counted — shedding means the target is far past saturation). Warmup runs at
 * the first step's rate and is discarded.
 */
export async function runLoadSteps(opts: RunOptions): Promise<StepResult[]> {
  const queue = new PrepareQueue(opts.prepare, opts.prepareDepth);
  const inFlight = new Set<Promise<void>>();
  const results: StepResult[] = [];

  const allSteps: (StepSpec & { warmup: boolean })[] = [
    ...(opts.warmupSec > 0 ? [{ rate: opts.steps[0].rate, durationSec: opts.warmupSec, warmup: true }] : []),
    ...opts.steps.map(s => ({ ...s, warmup: false })),
  ];

  try {
    for (const step of allSteps) {
      const samples: Sample[] = [];
      const errorSamples: string[] = [];
      let shed = 0;
      const intervalMs = 1000 / step.rate;
      const count = Math.floor(step.rate * step.durationSec);
      opts.log(`${step.warmup ? 'warmup' : 'step'}: ${step.rate} rps for ${step.durationSec}s (${count} requests)`);
      const base = performance.now();

      for (let i = 0; i < count; i++) {
        const at = base + i * intervalMs;
        const wait = at - performance.now();
        if (wait > 1) {
          await sleep(wait);
        }
        const req = await queue.take();
        const latenessMs = Math.max(0, performance.now() - at);
        if (inFlight.size >= opts.maxInFlight) {
          shed++;
          continue;
        }
        const promise = (async () => {
          const start = performance.now();
          let sample: Sample;
          try {
            const body = new ArrayBuffer(req.body.byteLength);
            new Uint8Array(body).set(req.body);
            const resp = await fetch(opts.url, {
              method: 'POST',
              headers: {
                'content-type': 'application/octet-stream',
                ...(req.teeAddress ? { [TEE_ID_HEADER]: req.teeAddress } : {}),
              },
              body,
              signal: AbortSignal.timeout(opts.timeoutMs),
            });
            const respBody = Buffer.from(await resp.arrayBuffer());
            const latencyMs = performance.now() - start;
            const { verdict, error } = await classify(resp.status, respBody, req.open);
            if (error && errorSamples.length < MAX_ERROR_SAMPLES) {
              errorSamples.push(`${verdict}: ${error.slice(0, 300)}`);
            }
            sample = { latencyMs, latenessMs, verdict };
          } catch (err) {
            const latencyMs = performance.now() - start;
            const name = (err as { name?: string }).name;
            const verdict: Verdict = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'transport-error';
            if (errorSamples.length < MAX_ERROR_SAMPLES) {
              errorSamples.push(`${verdict}: ${String(err).slice(0, 300)}`);
            }
            sample = { latencyMs, latenessMs, verdict };
          }
          samples.push(sample);
        })();
        inFlight.add(promise);
        void promise.finally(() => inFlight.delete(promise));
      }

      // Let this step's stragglers finish before summarizing so its percentiles include them.
      await Promise.allSettled([...inFlight]);
      if (!step.warmup) {
        const result = summarize(step, samples, shed, errorSamples);
        results.push(result);
        opts.log(
          `  done: ${result.completed} completed, ok=${result.verdicts.ok ?? 0}, p50=${result.latencyMs.p50.toFixed(0)}ms ` +
            `p99=${result.latencyMs.p99.toFixed(0)}ms${shed ? `, shed=${shed}` : ''}`,
        );
      }
    }
  } finally {
    queue.stop();
  }
  return results;
}
