/**
 * Keys on the test global that connect the coverage session, which lives in the test file's module registry, with
 * the jest test environment, which lives outside it.
 */
export const RUN_FINISH_HOOK = Symbol.for('@oxide/e2e-coverage/run-finish');
export const TEARDOWN_HOOK = Symbol.for('@oxide/e2e-coverage/teardown');

/** A hook the session puts on the test global. */
export type CoverageHook = () => Promise<void>;
