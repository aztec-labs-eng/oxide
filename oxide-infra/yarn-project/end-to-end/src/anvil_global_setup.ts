import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const ANVIL_PID = '__OXIDE_E2E_ANVIL_PID__';

export default async function globalSetup(): Promise<void> {
  const port = process.env.ANVIL_PORT ? Number(process.env.ANVIL_PORT) : await getFreePort();
  const child = spawn(
    'anvil',
    [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--accounts',
      '10',
      '--gas-limit',
      '45000000',
      '--chain-id',
      '31337',
    ],
    {
      env: { ...process.env, RAYON_NUM_THREADS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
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
      reject(new Error(`anvil exited with code ${code ?? 'null'} before listening. stderr: ${stderr}`));

    child.stdout!.on('data', onStdout);
    child.stderr!.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  process.env.ANVIL_RPC_URL = `http://127.0.0.1:${port}`;
  (globalThis as Record<string, unknown>)[ANVIL_PID] = child.pid;
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('failed to allocate an anvil port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}
