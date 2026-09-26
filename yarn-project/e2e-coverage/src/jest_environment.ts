import { type CoverageHook, RUN_FINISH_HOOK, TEARDOWN_HOOK } from './hooks.js';

/** The part of a jest test environment class that coverage uses. */
type EnvironmentClass = new (...args: any[]) => {
  global: object;
  handleTestEvent?(event: { name: string }, state: unknown): unknown;
  teardown(): Promise<void>;
};

async function callHook(global: object, key: symbol): Promise<void> {
  const hook = (global as Record<symbol, CoverageHook | undefined>)[key];
  if (hook) {
    try {
      await hook();
    } catch (err) {
      console.error('e2e-coverage:', err);
    }
  }
}

/**
 * Extends a jest test environment so that coverage runs after the last hook. jest-circus awaits `run_finish` with
 * no timeout, and the test file's modules are still loaded then. Teardown stops any anvil whose stop is still
 * deferred, for a run that ends before `run_finish`.
 */
export function withE2ECoverage<T extends EnvironmentClass>(Base: T): T {
  return class extends Base {
    override async handleTestEvent(event: { name: string }, state: unknown): Promise<void> {
      await super.handleTestEvent?.(event, state);
      if (event.name === 'run_finish') {
        await callHook(this.global, RUN_FINISH_HOOK);
      }
    }

    override async teardown(): Promise<void> {
      await callHook(this.global, TEARDOWN_HOOK);
      await super.teardown();
    }
  };
}
