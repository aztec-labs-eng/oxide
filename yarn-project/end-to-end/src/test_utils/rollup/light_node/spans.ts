// Wall-clock accounting for LIGHT_NODE runs. Code under test (including patched node_modules, through
// globalThis.__lnSpan) wraps work in named spans. A span's exclusive time is its duration minus its children's, so
// the exclusive times of one test, plus the time outside every span, add up to the test's wall time.
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

interface Frame {
  child: number;
}

const als = new AsyncLocalStorage<Frame>();
export const totals = new Map<string, { ms: number; n: number }>();

function add(name: string, ms: number, n = 1) {
  const t = totals.get(name) ?? { ms: 0, n: 0 };
  t.ms += ms;
  t.n += n;
  totals.set(name, t);
}

/** Runs `fn` as span `name`. A synchronous result stays synchronous. */
export function span<T>(name: string, fn: () => T): T {
  const parent = als.getStore();
  const frame: Frame = { child: 0 };
  const start = performance.now();
  const end = () => {
    const ms = performance.now() - start;
    add(name, Math.max(0, ms - frame.child));
    if (parent) parent.child += ms;
  };
  let result: T;
  try {
    result = als.run(frame, fn);
  } catch (err) {
    end();
    throw err;
  }
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    return (result as unknown as Promise<unknown>).finally(end) as T;
  }
  end();
  return result;
}

/** Records `ms` already spent as span `name`, a child of the current span (for waits measured elsewhere). */
export function record(name: string, ms: number) {
  add(name, ms);
  const parent = als.getStore();
  if (parent) parent.child += ms;
}

/** Binds `fn` to the caller's span, for work a queue runs later from its own context. */
export const bind = <A extends unknown[], R>(fn: (...args: A) => R): ((...args: A) => R) => AsyncResource.bind(fn);

/** Wraps every function on `target` (own and prototype) as span `${prefix}.${method}`. */
export function spanMethods<T extends object>(target: T, prefix: string): T {
  return new Proxy(target, {
    get(obj, key, receiver) {
      const value = Reflect.get(obj, key, receiver);
      if (typeof value !== 'function' || typeof key !== 'string' || key === 'constructor') return value;
      return (...args: unknown[]) => span(`${prefix}.${key}`, () => value.apply(obj, args));
    },
  });
}

export function snapshot() {
  return new Map([...totals].map(([k, v]) => [k, { ...v }]));
}

export function diff(after: Map<string, { ms: number; n: number }>, before: Map<string, { ms: number; n: number }>) {
  const out: Record<string, { ms: number; n: number }> = {};
  for (const [k, v] of after) {
    const b = before.get(k) ?? { ms: 0, n: 0 };
    if (v.ms - b.ms > 0.5 || v.n > b.n) out[k] = { ms: v.ms - b.ms, n: v.n - b.n };
  }
  return out;
}

Object.assign(globalThis, { __lnSpan: span, __lnRecord: record, __lnBind: bind });
