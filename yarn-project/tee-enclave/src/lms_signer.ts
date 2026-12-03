import { randomBytes } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';

import {
  LMS_N,
  type LmsKeygenJob,
  type LmsPublicKey,
  type LmsTreeSecret,
  buildSubtree,
  buildTop,
  encodeLmsPublicKey,
  lmsSignWithLeaf,
  lmsTreeByteLength,
} from './lms.js';
import { SignatureBudget } from './signature_budget.js';

/** Height of the enclave's LMS tree: 2^20 one-time keys, above the largest signature budget. */
export const ENCLAVE_LMS_HEIGHT = 20;
const SUBTREE_HEIGHT_MAX = 12;
const LEAF_BITMAP_WORD_BITS = 32;

/** Structured-clone-safe form of an LMS key. The buffers are shared, so every worker signs from one key state. */
export interface LmsKeyWorkerData {
  height: number;
  identifier: Uint8Array;
  seed: Uint8Array;
  root: Uint8Array;
  tree: SharedArrayBuffer;
  counter: SharedArrayBuffer;
  usedLeaves: SharedArrayBuffer;
  usableLeaves: number;
}

export interface LmsKeygenOptions {
  height?: number;
  workers?: number;
  /** The worker script. Tests pass a source stand-in. */
  entry?: URL;
}

/**
 * An LMS private key, with the state that keeps each one-time key single-use.
 *
 * The key owns its leaf counter. The counter is the `SignatureBudget` counter, so the index
 * that `consume()` returns is the leaf, in one `Atomics.add`. A signer can only get a budget
 * from `createBudget()`, so a key and its counter cannot be separated. `usedLeaves` is a
 * second, independent guard: a bit per leaf, set with `Atomics.or` before the leaf signs.
 */
export class LmsPrivateKey {
  readonly publicKey: LmsPublicKey;
  private readonly secret: LmsTreeSecret;
  private readonly tree: SharedArrayBuffer;
  private readonly counter: SharedArrayBuffer;
  private readonly usedLeaves: SharedArrayBuffer;
  private readonly usableLeaves: number;

  private constructor(
    secret: LmsTreeSecret,
    root: Uint8Array,
    tree: SharedArrayBuffer,
    counter: SharedArrayBuffer,
    usedLeaves: SharedArrayBuffer,
    usableLeaves: number,
  ) {
    this.secret = secret;
    this.usableLeaves = usableLeaves;
    this.tree = tree;
    this.counter = counter;
    this.usedLeaves = usedLeaves;
    this.publicKey = { height: secret.height, identifier: Buffer.from(secret.identifier), root: Buffer.from(root) };
  }

  /** Generates a fresh key: a random identifier and seed, and the whole tree, built in parallel worker threads. */
  static generate(options: LmsKeygenOptions = {}): Promise<LmsPrivateKey> {
    const height = options.height ?? ENCLAVE_LMS_HEIGHT;
    return LmsPrivateKey.fromSeed({ height, identifier: randomBytes(16), seed: randomBytes(LMS_N) }, options);
  }

  /** Builds the key for a given identifier and seed. Production code uses `generate`; tests use known-answer seeds. */
  static async fromSeed(secret: LmsTreeSecret, options: LmsKeygenOptions = {}): Promise<LmsPrivateKey> {
    const tree = new SharedArrayBuffer(lmsTreeByteLength(secret.height));
    const subtreeHeight = Math.min(secret.height, SUBTREE_HEIGHT_MAX);
    const job: LmsKeygenJob = { secret, tree, nextSubtree: new SharedArrayBuffer(4), subtreeHeight };
    const workers = Math.max(1, options.workers ?? availableParallelism());
    const entry = options.entry ?? new URL('./lms_keygen_worker.js', import.meta.url);
    await Promise.all(Array.from({ length: workers }, () => runWorker(entry, job)));
    const root = buildTop(secret, new Uint8Array(tree), subtreeHeight);
    return LmsPrivateKey.withFreshState(secret, root, tree, 1 << secret.height);
  }

  /**
   * A height-20 key for tests, built on this thread in about 0.3 s. Only the first `2^populatedHeight` leaves are
   * real. The other subtrees of that height are zero bytes, so their leaves cannot sign. The budget may not exceed
   * the real leaves. Signatures verify against the same L1 verifier as a full key.
   */
  static forTesting(populatedHeight = 10, height = ENCLAVE_LMS_HEIGHT): LmsPrivateKey {
    const secret = { height, identifier: randomBytes(16), seed: randomBytes(LMS_N) };
    const tree = new SharedArrayBuffer(lmsTreeByteLength(height));
    const nodes = new Uint8Array(tree);
    buildSubtree(secret, nodes, 0, populatedHeight);
    const root = buildTop(secret, nodes, populatedHeight);
    return LmsPrivateKey.withFreshState(secret, root, tree, 1 << populatedHeight);
  }

  private static withFreshState(
    secret: LmsTreeSecret,
    root: Uint8Array,
    tree: SharedArrayBuffer,
    usableLeaves: number,
  ): LmsPrivateKey {
    return new LmsPrivateKey(
      secret,
      root,
      tree,
      new SharedArrayBuffer(4),
      new SharedArrayBuffer(((1 << secret.height) / LEAF_BITMAP_WORD_BITS) * 4),
      usableLeaves,
    );
  }

  get encodedPublicKey(): Buffer {
    return encodeLmsPublicKey(this.publicKey);
  }

  /** The signature budget over this key's own leaf counter. The limit may not exceed the number of leaves. */
  createBudget(effectiveLimit: number, onExhausted?: () => void): SignatureBudget {
    if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > this.usableLeaves) {
      throw new Error(`signature budget ${effectiveLimit} does not fit an LMS tree of ${this.usableLeaves} leaves`);
    }
    return new SignatureBudget(effectiveLimit, this.counter, onExhausted);
  }

  /** Whether `budget` counts on this key's leaf counter, so that its indices are this key's leaves. */
  ownsBudget(budget: SignatureBudget): boolean {
    return budget.toWorkerData().counter === this.counter;
  }

  /**
   * Signs with leaf `q`. Only `LmsSigner` calls this, with the index from this key's budget.
   * The leaf bit makes a second use of `q` throw before any one-time key material is used.
   */
  signWithLeaf(q: number, message: Uint8Array): Buffer {
    if (!Number.isInteger(q) || q < 0 || q >= 1 << this.secret.height) {
      throw new Error(`LMS leaf index ${q} is out of range`);
    }
    const words = new Int32Array(this.usedLeaves);
    const bit = 1 << (q % LEAF_BITMAP_WORD_BITS);
    const previous = Atomics.or(words, Math.floor(q / LEAF_BITMAP_WORD_BITS), bit);
    if (previous & bit) {
      throw new Error(`LMS leaf ${q} was already used`);
    }
    return lmsSignWithLeaf(this.secret, new Uint8Array(this.tree), q, message, randomBytes(LMS_N));
  }

  toWorkerData(): LmsKeyWorkerData {
    return {
      height: this.secret.height,
      identifier: Uint8Array.from(this.secret.identifier),
      seed: Uint8Array.from(this.secret.seed),
      root: Uint8Array.from(this.publicKey.root),
      tree: this.tree,
      counter: this.counter,
      usedLeaves: this.usedLeaves,
      usableLeaves: this.usableLeaves,
    };
  }

  static fromWorkerData(data: LmsKeyWorkerData): LmsPrivateKey {
    return new LmsPrivateKey(
      { height: data.height, identifier: data.identifier, seed: data.seed },
      data.root,
      data.tree,
      data.counter,
      data.usedLeaves,
      data.usableLeaves,
    );
  }
}

/**
 * Signs with the next leaf of an LMS key. Each signature consumes one unit of the key's budget. Other signers,
 * such as the enclave's secp256k1 note signer, may share the budget. Their signatures skip leaves, which is safe.
 */
export class LmsSigner {
  readonly budget: SignatureBudget;
  private readonly key: LmsPrivateKey;

  /** Takes a budget from `key.createBudget`. A budget over any other counter throws. */
  constructor(key: LmsPrivateKey, budget: SignatureBudget) {
    if (!key.ownsBudget(budget)) {
      throw new Error('LMS signer needs a budget over its own key counter');
    }
    this.key = key;
    this.budget = budget;
  }

  get publicKey(): LmsPublicKey {
    return this.key.publicKey;
  }

  sign(message: Uint8Array): Buffer {
    return this.key.signWithLeaf(this.budget.consume(), message);
  }
}

function runWorker(entry: URL, job: LmsKeygenJob): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(entry, { workerData: job });
    worker.once('error', reject);
    worker.once('exit', code => (code === 0 ? resolve() : reject(new Error(`LMS keygen worker exited with ${code}`))));
  });
}
