// The entry of the source runner: the process that runs this release's own code for the inter-rollup migration tests
// of a later release. It speaks the protocol of `@oxide/migration-lib` on stdin and file descriptor 3, and logs to
// stderr.
//
// The runner reuses the e2e test utilities outside jest, so it first maps `@jest/globals` to a shim and gives upstream
// `setup()` the global `expect` that it reads.
import { registerHooks } from 'node:module';

const JEST_GLOBALS_SHIM = new URL('./jest_globals_shim.js', import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@jest/globals') {
      return { url: JEST_GLOBALS_SHIM, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// The same L1 fee setting that the e2e jest setup file applies (see test_utils/l1_fee_env.ts).
process.env.L1_PRIORITY_FEE_BUMP_PERCENTAGE = '0';

const { expect } = await import('expect');
(globalThis as { expect?: unknown }).expect = expect;

const { serveRunner } = await import('@oxide/migration-lib/runner_server.js');
const { SourceRunner } = await import('./source_runner.js');

try {
  await serveRunner(new SourceRunner().handlers());
  process.exit(0);
} catch (err) {
  console.error('migration-runner: stopping on error', err);
  process.exit(1);
}
