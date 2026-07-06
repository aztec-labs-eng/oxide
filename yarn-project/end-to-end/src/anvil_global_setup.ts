// Boots a sidecar anvil before any test runs and exports ETHEREUM_HOSTS so upstream
// `setup()` (in @aztec/end-to-end) takes the "external L1" branch and skips its own
// `startAnvil()`. That upstream branch is broken at this dependency version:
// `dest/test/start_anvil.js` spawns `scripts/anvil_kill_wrapper.sh`, but the package's
// `files` field only ships `dest` and `src` — so `spawn()` fires ENOENT. The function
// only listens for `'close'`, never `'error'`. Under Jest, the uncaughtException handler
// swallows the throw, Node never emits `'close'` after a caught `'error'`, and `setup()`
// hangs forever waiting on a Promise that can't settle.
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
      // Without a block interval anvil boots in automine; upstream `setup()` then skips its
      // interval-mining restore (it assumes it only enabled automine itself), every L1 tx mines a
      // block whose timestamp jumps +4s (the block timestamp interval set during L1 deploys), L1
      // time races ahead of the slot schedule, and the sequencer rejects every checkpoint proposal
      // as expired — no L2 block ever mines.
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

  // Belt-and-suspenders cleanup paths for cases jest's globalTeardown doesn't cover:
  //   - 'exit'  fires on normal Node exit (after globalTeardown, after uncaughtException).
  //   - SIGINT/SIGTERM is what shells / `kill` send. Node's 'exit' does NOT fire for
  //     signal-killed processes, so we need explicit handlers. We re-exit with the
  //     conventional 128+signal code so the kill still looks like a kill to callers.
  // SIGKILL is uncatchable; that floor is unavoidable here too.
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
