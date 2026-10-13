import { spawn } from 'node:child_process';

/** Starts an anvil on a free port, for the tests and the demo. `ANVIL_BIN` overrides the binary. */
export async function spawnAnvil(args: string[] = []): Promise<{ url: string; stop: () => void }> {
  const child = spawn(process.env.ANVIL_BIN ?? 'anvil', ['--port', '0', ...args]);
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = /Listening on ([\d.]+:\d+)/.exec(output);
      if (match) {
        resolve(`http://${match[1]}`);
      }
    });
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`anvil exited with ${code}: ${output}`)));
  });
  return { url, stop: () => child.kill() };
}
