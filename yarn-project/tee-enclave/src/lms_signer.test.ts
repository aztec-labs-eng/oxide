import { describe, expect, it, jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';

import { LMS_N, lmsVerify } from './lms.js';
import { LmsPrivateKey, LmsSigner } from './lms_signer.js';

const KEYGEN_WORKER = new URL('./testing/lms_keygen_test_worker.ts', import.meta.url);
const SIGN_WORKER = new URL('./testing/lms_sign_test_worker.ts', import.meta.url);

function smallKey(height = 10): Promise<LmsPrivateKey> {
  return LmsPrivateKey.fromSeed(
    { height, identifier: randomBytes(16), seed: randomBytes(LMS_N) },
    { workers: 2, entry: KEYGEN_WORKER },
  );
}

function signInWorker(key: LmsPrivateKey, limit: number, count: number): Promise<Uint8Array[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SIGN_WORKER, { workerData: { key: key.toWorkerData(), limit, count } });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

describe('LmsSigner', () => {
  it('signs with the leaf that the budget counter returns, starting at 0', async () => {
    const key = await smallKey();
    const signer = new LmsSigner(key, 10);
    for (let q = 0; q < 5; q++) {
      const message = Buffer.from(`withdrawal ${q}`);
      const signature = signer.sign(message);
      expect(signature.readUInt32BE(0)).toBe(q);
      expect(lmsVerify(key.encodedPublicKey, message, signature)).toBe(true);
    }
    expect(signer.budget.remaining()).toBe(5);
  });

  it('gives every concurrent worker a different leaf of one shared counter', async () => {
    const key = await smallKey();
    const main = new LmsSigner(key, 1024);
    const results = await Promise.all([
      signInWorker(key, 1024, 40),
      signInWorker(key, 1024, 40),
      signInWorker(key, 1024, 40),
    ]);
    const mainSignatures = Array.from({ length: 10 }, () => main.sign(Buffer.from('main')));
    const leaves = [...results.flat(), ...mainSignatures].map(sig => Buffer.from(sig).readUInt32BE(0));
    expect(new Set(leaves).size).toBe(130);
    expect(Math.max(...leaves)).toBe(129);
    for (const [w, signatures] of results.entries()) {
      signatures.forEach((sig, i) =>
        expect(lmsVerify(key.encodedPublicKey, Buffer.from(`message ${i}`), sig)).toBe(true),
      );
      expect(signatures).toHaveLength(40);
      expect(w).toBeLessThan(3);
    }
    expect(main.budget.remaining()).toBe(1024 - 130);
  });

  it('shares one counter between every signer and copy of a key', async () => {
    const key = await smallKey();
    const copy = LmsPrivateKey.fromWorkerData(key.toWorkerData());
    const a = new LmsSigner(key, 100);
    const b = new LmsSigner(copy, 100);
    const leaves = [a, b, a, b].map(s => s.sign(Buffer.from('x')).readUInt32BE(0));
    expect(leaves).toEqual([0, 1, 2, 3]);
  });

  it('refuses a budget larger than the tree', async () => {
    const key = await smallKey(5);
    expect(() => new LmsSigner(key, 33)).toThrow('does not fit an LMS tree of height 5');
    expect(() => new LmsSigner(key, 0)).toThrow('does not fit');
    expect(() => new LmsSigner(key, 32)).not.toThrow();
  });

  it('stops signing when the budget runs out, before it uses a leaf', async () => {
    const key = await smallKey(5);
    const onExhausted = jest.fn();
    const signer = new LmsSigner(key, 3, onExhausted);
    signer.sign(Buffer.from('a'));
    signer.sign(Buffer.from('b'));
    signer.sign(Buffer.from('c'));
    expect(() => signer.sign(Buffer.from('d'))).toThrow('signature budget exhausted');
    expect(onExhausted).toHaveBeenCalledTimes(1);
  });

  it('refuses to sign twice with one leaf even if the counter is rewound', async () => {
    const key = await smallKey(5);
    const signer = new LmsSigner(key, 32);
    signer.sign(Buffer.from('first'));
    Atomics.store(new Int32Array(key.toWorkerData().counter), 0, 0);
    expect(() => signer.sign(Buffer.from('second'))).toThrow('LMS leaf 0 was already used');
    expect(signer.sign(Buffer.from('third')).readUInt32BE(0)).toBe(1);
  });

  it('refuses a leaf index outside the tree', async () => {
    const key = await smallKey(5);
    expect(() => key.signWithLeaf(32, Buffer.from('x'))).toThrow();
  });
});
