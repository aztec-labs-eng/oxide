// Test worker for lms_signer.test.ts: rebuilds the key from worker data, signs `count` messages,
// and returns the signatures. Node runs it from TypeScript source. The resolve hook maps the
// `.js` imports inside the enclave sources to their `.ts` files.
import { registerHooks } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.startsWith('.') && specifier.endsWith('.js')) {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      }
      throw err;
    }
  },
});

const { LmsPrivateKey, LmsSigner } = await import('../lms_signer.js');
const { key, limit, count } = workerData as { key: unknown; limit: number; count: number };
const lmsKey = LmsPrivateKey.fromWorkerData(key as never);
const signer = new LmsSigner(lmsKey, lmsKey.createBudget(limit));
const signatures: Uint8Array[] = [];
for (let i = 0; i < count; i++) {
  signatures.push(signer.sign(Buffer.from(`message ${i}`)));
}
parentPort!.postMessage(signatures);
