// Counterpart to anvil_global_setup.ts — kills the sidecar anvil after the suite
// finishes. Reads the PID from the shared globalThis slot the setup stashed it on.
const ANVIL_GLOBAL = '__OXIDE_ANVIL_PID__';

export default async function globalTeardown(): Promise<void> {
  const pid = (globalThis as Record<string, unknown>)[ANVIL_GLOBAL] as number | undefined;
  if (!pid) {
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already dead
  }
}
