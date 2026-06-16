const ANVIL_PID = '__OXIDE_E2E_ANVIL_PID__';

export default function globalTeardown(): void {
  const pid = (globalThis as Record<string, unknown>)[ANVIL_PID];
  if (typeof pid !== 'number') {
    return;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}
