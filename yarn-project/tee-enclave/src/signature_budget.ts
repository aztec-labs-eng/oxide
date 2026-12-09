import { randomInt } from 'node:crypto';

export const MAX_SIGNATURES_PER_KEY = 1_000_000;

/** Structured-clone-safe form: the SharedArrayBuffer is shared with workers. */
export interface SignatureBudgetWorkerData {
  effectiveLimit: number;
  counter: SharedArrayBuffer;
}

/** Shared cap on ECDSA signatures across all workers. */
export class SignatureBudget {
  readonly effectiveLimit: number;
  private readonly used: Int32Array;
  private readonly onExhausted?: () => void;
  private exhaustedFired = false;

  constructor(effectiveLimit: number, counter: SharedArrayBuffer = new SharedArrayBuffer(4), onExhausted?: () => void) {
    this.effectiveLimit = effectiveLimit;
    this.used = new Int32Array(counter);
    this.onExhausted = onExhausted;
  }

  /** Draws the effective limit with downward jitter so tees that boot together do not exhaust together. */
  static drawEffectiveLimit(limit = MAX_SIGNATURES_PER_KEY): number {
    return limit - randomInt(0, Math.floor(limit / 10) + 1);
  }

  static create(limit = MAX_SIGNATURES_PER_KEY): SignatureBudget {
    return new SignatureBudget(SignatureBudget.drawEffectiveLimit(limit));
  }

  /**
   * Reserves one signature and returns its index: 0 for the first signature, 1 for the next, and so on
   * across all workers. Past the limit it fires `onExhausted` (once) and throws.
   */
  consume(): number {
    const prev = Atomics.add(this.used, 0, 1);
    if (prev >= this.effectiveLimit) {
      if (!this.exhaustedFired) {
        this.exhaustedFired = true;
        this.onExhausted?.();
      }
      throw new Error('signature budget exhausted');
    }
    return prev;
  }

  remaining(): number {
    return Math.max(0, this.effectiveLimit - Atomics.load(this.used, 0));
  }

  toWorkerData(): SignatureBudgetWorkerData {
    return { effectiveLimit: this.effectiveLimit, counter: this.used.buffer as SharedArrayBuffer };
  }

  static fromWorkerData(data: SignatureBudgetWorkerData, onExhausted?: () => void): SignatureBudget {
    return new SignatureBudget(data.effectiveLimit, data.counter, onExhausted);
  }
}
