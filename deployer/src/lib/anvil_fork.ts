import { spawn } from 'node:child_process';
import net from 'node:net';

import { requireValue, run } from './commands.js';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

// Every write in work is directed to this disposable local chain.
export async function withAnvilFork<T>(
  forkUrl: string | undefined,
  work: (rpc: string) => Promise<T> | T,
  forkBlockNumber?: number,
): Promise<T> {
  requireValue(
    forkBlockNumber === undefined || (Number.isSafeInteger(forkBlockNumber) && forkBlockNumber >= 0),
    'Invalid fork block',
  );
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn(
    'anvil',
    [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--silent',
      ...(forkUrl
        ? [
            '--fork-url',
            forkUrl,
            ...(forkBlockNumber === undefined ? [] : ['--fork-block-number', String(forkBlockNumber)]),
          ]
        : []),
    ],
    { stdio: 'ignore' },
  );
  let failed = false;
  anvil.once('error', () => {
    failed = true;
  });
  const closed = new Promise<void>(resolve => anvil.once('close', () => resolve()));
  try {
    const deadline = Date.now() + 30_000;
    while (run('cast', ['chain-id', '--rpc-url', rpc], { allowFailure: true }).status !== 0) {
      requireValue(!failed && anvil.exitCode === null && Date.now() < deadline, 'Local Anvil chain did not start');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return await work(rpc);
  } finally {
    anvil.kill('SIGKILL');
    await closed;
  }
}
