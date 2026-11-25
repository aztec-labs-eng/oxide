import { spawn } from 'node:child_process';
import net from 'node:net';

import { requireValue, run } from './commands.js';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

// Runs `use` against a temporary local Anvil chain, a fork of forkUrl when it is given. No transaction is sent to
// forkUrl. The chain stops when `use` returns.
export async function withLocalAnvil<T>(forkUrl: string | undefined, use: (rpc: string) => Promise<T>): Promise<T> {
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent', ...(forkUrl ? ['--fork-url', forkUrl] : [])], {
    stdio: 'ignore',
  });
  let startError: Error | undefined;
  anvil.once('error', error => {
    startError = error;
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 300 && !ready; attempt++) {
      if (startError) throw startError;
      ready = run('cast', ['chain-id', '--rpc-url', rpc], { allowFailure: true }).status === 0;
      if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
    }
    requireValue(ready, 'local Anvil chain did not start');
    return await use(rpc);
  } finally {
    anvil.kill();
  }
}
