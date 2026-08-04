import {
  type Address,
  type Hex,
  decodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  parseAbiParameters,
  toHex,
} from 'viem';
import { namehash, packetToBytes } from 'viem/ens';

/**
 * Client-side load-test helpers for the resolver gateway: build the EIP-3668 CCIP request the way a wallet
 * would, drive a fixed-concurrency closed loop against it, and summarize the latencies. Kept dependency-free
 * (viem only) and side-effect-free so the request builder is unit-testable against the gateway's own decoder.
 */

const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);
const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);

/** CCIP `resolve(name, addr(namehash))` calldata — the `data` blob the gateway decodes back to a nameHash. */
export function encodeResolveCallData(name: string): Hex {
  const inner = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [namehash(name)] });
  return encodeFunctionData({ abi: RESOLVE_ABI, functionName: 'resolve', args: [toHex(packetToBytes(name)), inner] });
}

/** EIP-3668 GET path `/{sender}/{data}.json` the gateway serves; `sender` must equal the AccountRegistry. */
export function resolveRequestPath(registry: Address, name: string): string {
  return `/${registry}/${encodeResolveCallData(name)}.json`;
}

/** Decode the gateway's `{data}` field into the on-chain `resolveWithProof` tuple. */
export function decodeResolveResponse(data: Hex): { proof: Hex; publicInputs: readonly Hex[]; sipa: Address } {
  const [proof, publicInputs, sipa] = decodeAbiParameters(parseAbiParameters('bytes,bytes32[],address'), data);
  return { proof, publicInputs, sipa };
}

export type RequestResult = {
  /** ms since the run started when the request was issued. */
  ts: number;
  name: string;
  status: number;
  ms: number;
  /** SIPA decoded from a 2xx body — also proves the response is a well-formed proof tuple. */
  sipa?: Address;
  /** Set for non-2xx (or a 2xx whose body failed to decode): a short snippet for the error taxonomy. */
  error?: string;
};

/** Issue one resolve against `base` and time it. Never throws — network errors map to `status: 0`. */
export async function resolveOnce(
  base: string,
  registry: Address,
  name: string,
  startedAt: number,
  now: () => number,
): Promise<RequestResult> {
  const url = base.replace(/\/$/, '') + resolveRequestPath(registry, name);
  const t0 = now();
  try {
    const res = await fetch(url);
    const body = await res.text();
    const ms = now() - t0;
    if (res.status < 200 || res.status >= 300) {
      return { ts: t0 - startedAt, name, status: res.status, ms, error: snippet(body) };
    }
    try {
      const { sipa } = decodeResolveResponse(JSON.parse(body).data as Hex);
      return { ts: t0 - startedAt, name, status: res.status, ms, sipa };
    } catch (err) {
      return { ts: t0 - startedAt, name, status: res.status, ms, error: `undecodable 2xx: ${snippet(String(err))}` };
    }
  } catch (err) {
    return { ts: t0 - startedAt, name, status: 0, ms: now() - t0, error: snippet(String(err)) };
  }
}

function snippet(s: string): string {
  const t = s.trim().replace(/\s+/g, ' ');
  return t.length > 200 ? t.slice(0, 200) + '…' : t;
}

/**
 * Run a fixed-concurrency closed loop for `durationMs`: `concurrency` workers each issue resolves back-to-back
 * (round-robin over `names`), one in flight per worker. `onResult` receives every completed request (for JSONL
 * streaming); `shouldStop` is polled between requests so a caller can abort early (e.g. on low CPU credits).
 */
export async function runClosedLoop(opts: {
  base: string;
  registry: Address;
  names: string[];
  concurrency: number;
  durationMs: number;
  now: () => number;
  onResult?: (r: RequestResult) => void;
  shouldStop?: () => boolean;
}): Promise<RequestResult[]> {
  const { base, registry, names, concurrency, durationMs, now, onResult, shouldStop } = opts;
  const startedAt = now();
  const deadline = startedAt + durationMs;
  const results: RequestResult[] = [];
  let cursor = 0;

  const worker = async () => {
    while (now() < deadline && !shouldStop?.()) {
      const name = names[cursor++ % names.length];
      const r = await resolveOnce(base, registry, name, startedAt, now);
      results.push(r);
      onResult?.(r);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

/**
 * Issue resolves on a fixed wall-clock schedule for `durationMs`, without waiting for responses. The offered rate
 * is what the edge throttle is configured against, so measuring it needs a driver whose send rate is independent
 * of how long the gateway takes — a closed loop would silently settle below the limit and never provoke a 429.
 */
export async function runOpenLoop(opts: {
  base: string;
  registry: Address;
  names: string[];
  ratePerSec: number;
  durationMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  onResult?: (r: RequestResult) => void;
}): Promise<RequestResult[]> {
  const { base, registry, names, ratePerSec, durationMs, now, sleep, onResult } = opts;
  const startedAt = now();
  const intervalMs = 1000 / ratePerSec;
  const results: RequestResult[] = [];
  const inFlight: Array<Promise<void>> = [];

  for (let i = 0; i * intervalMs < durationMs; i++) {
    const wait = startedAt + i * intervalMs - now();
    if (wait > 0) {
      await sleep(wait);
    }
    const name = names[i % names.length];
    inFlight.push(
      resolveOnce(base, registry, name, startedAt, now).then(r => {
        results.push(r);
        onResult?.(r);
      }),
    );
  }
  await Promise.all(inFlight);
  return results;
}

/** Fire `count` resolves at once — the shape the API stage's burst allowance is defined against. */
export async function runBurst(opts: {
  base: string;
  registry: Address;
  names: string[];
  count: number;
  now: () => number;
}): Promise<RequestResult[]> {
  const { base, registry, names, count, now } = opts;
  const startedAt = now();
  return await Promise.all(
    Array.from({ length: count }, (_, i) => resolveOnce(base, registry, names[i % names.length], startedAt, now)),
  );
}

export function percentile(sortedMs: number[], p: number): number {
  if (sortedMs.length === 0) {
    return 0;
  }
  const idx = Math.min(sortedMs.length - 1, Math.floor((p / 100) * sortedMs.length));
  return sortedMs[idx];
}

export type LoadSummary = {
  total: number;
  ok: number;
  rps: number;
  p50: number;
  p90: number;
  p99: number;
  min: number;
  max: number;
  /** Status-code histogram (0 = network error). */
  statuses: Record<number, number>;
};

/** Aggregate raw results into throughput + latency percentiles (over successful requests only). */
export function summarize(results: RequestResult[], wallMs: number): LoadSummary {
  const statuses: Record<number, number> = {};
  for (const r of results) {
    statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  }
  const okMs = results
    .filter(r => r.status >= 200 && r.status < 300)
    .map(r => r.ms)
    .sort((a, b) => a - b);
  return {
    total: results.length,
    ok: okMs.length,
    rps: wallMs > 0 ? (okMs.length / wallMs) * 1000 : 0,
    p50: percentile(okMs, 50),
    p90: percentile(okMs, 90),
    p99: percentile(okMs, 99),
    min: okMs[0] ?? 0,
    max: okMs[okMs.length - 1] ?? 0,
    statuses,
  };
}
