// Boots a sidecar anvil before any test runs and exports ETHEREUM_HOSTS so upstream `setup()` (in
// @aztec/end-to-end) takes the "external L1" branch and skips its own `startAnvil()`. That branch is broken
// at this dependency version: it spawns a shell script the package doesn't ship, and since it only listens
// for `'close'` and never `'error'`, the resulting ENOENT leaves `setup()` hanging forever.
import { spawn } from 'node:child_process';

const ANVIL_GLOBAL = '__OXIDE_ANVIL_PID__';

export default async function globalSetup(): Promise<void> {
  const port = process.env.ANVIL_PORT ? parseInt(process.env.ANVIL_PORT) : 8545;

  const child = spawn(
    'anvil',
    // prettier-ignore
    [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--accounts',
      '20',
      '--gas-limit',
      '45000000',
      '--chain-id',
      '31337',
      // 4s L1 blocks, matching PIPELINING_SETUP_OPTS.ethereumSlotDuration (see rollup_setup.ts).
      '--block-time',
      '4',
      '--slots-in-an-epoch',
      '1',
      '--hardfork',
      'osaka',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RAYON_NUM_THREADS: '1' },
    },
  );

  await new Promise<void>((resolve, reject) => {
    let stderr = '';
    const onStdout = (data: Buffer) => {
      if (data.toString().includes('Listening on')) {
        child.stdout!.off('data', onStdout);
        child.stderr!.off('data', onStderr);
        child.off('error', onError);
        child.off('exit', onExit);
        // Keep pipes drained so anvil doesn't block on full buffers later.
        child.stdout!.resume();
        child.stderr!.resume();
        resolve();
      }
    };
    const onStderr = (data: Buffer) => {
      stderr += data.toString();
    };
    const onError = (err: Error) => reject(err);
    const onExit = (code: number | null) =>
      reject(new Error(`anvil exited with code ${code} before listening. stderr: ${stderr}`));
    child.stdout!.on('data', onStdout);
    child.stderr!.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  process.env.ETHEREUM_HOSTS = `http://127.0.0.1:${port}`;
  // The name-resolution e2e talks to anvil directly (no rollup), so it reads the bare RPC URL.
  process.env.ANVIL_RPC_URL = `http://127.0.0.1:${port}`;
  (globalThis as Record<string, unknown>)[ANVIL_GLOBAL] = child.pid;

  // Cleanup paths jest's globalTeardown doesn't cover. Node's 'exit' does not fire for signal-killed
  // processes, so SIGINT/SIGTERM need explicit handlers; they re-exit with the conventional 128+signal code
  // so the kill still looks like a kill to callers. SIGKILL is uncatchable and leaks the child.
  const killAnvil = () => {
    try {
      process.kill(child.pid!, 'SIGTERM');
    } catch {
      // already dead
    }
  };
  process.on('exit', killAnvil);
  const onSignal = (signal: NodeJS.Signals) => {
    killAnvil();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
}
