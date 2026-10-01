import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

/** Anvil from the aztec-up toolchain that `aztec-toolchain.sh` pins. */
const ANVIL = 'aztec-anvil';

/** Starts anvil on a free local port for a test. */
export async function startAnvil() {
  const child = spawn(ANVIL, ['--host', '127.0.0.1', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const rpcUrl = await listeningUrl(child);
    // Anvil logs every request. Discard the output, so that a full pipe does not stop anvil.
    child.stdout.resume();
    child.stderr.resume();
    return { rpcUrl, stop: () => stop(child) };
  } catch (err) {
    await stop(child);
    throw err;
  }
}

function listeningUrl(child: ChildProcessByStdio<null, Readable, Readable>): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const onStdout = (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = stdout.match(/Listening on ([\d.]+):(\d+)/);
      if (match) {
        cleanUp();
        resolve(`http://${match[1]}:${match[2]}`);
      }
    };
    const onStderr = (chunk: Buffer) => {
      stderr += chunk.toString();
    };
    const onError = (err: Error) => {
      cleanUp();
      reject(err);
    };
    const onExit = (code: number | null) => {
      cleanUp();
      reject(new Error(`${ANVIL} stopped with code ${code} before it listened: ${stderr}`));
    };
    const cleanUp = () => {
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.on('error', onError);
    child.on('exit', onExit);
  });
}

function stop(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
}
