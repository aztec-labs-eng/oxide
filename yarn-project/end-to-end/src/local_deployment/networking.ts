import { execFileSync } from 'node:child_process';
import { createServer, isIPv4 } from 'node:net';

export function selectRpcBindHosts(gateway?: string) {
  if (gateway === undefined) {
    return ['127.0.0.1'];
  }
  const [first, second] = gateway.split('.').map(Number);
  const privateAddress =
    isIPv4(gateway) &&
    (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168));
  if (!privateAddress) {
    throw new Error('Docker must provide a private IPv4 bridge gateway');
  }
  return ['127.0.0.1', gateway];
}

export async function assertRpcBindHost(host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', error =>
      reject(
        new Error(`Cannot bind Docker gateway ${host}; the Docker Engine must run on this machine`, { cause: error }),
      ),
    );
    probe.listen(0, host, () => probe.close(error => (error ? reject(error) : resolve())));
  });
}

export async function discoverRpcBindHosts() {
  const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10_000 }).trim();
  if (/docker desktop/i.test(docker(['info', '--format', '{{.OperatingSystem}}']))) {
    return selectRpcBindHosts();
  }
  const gateway = docker(['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']);
  const hosts = selectRpcBindHosts(gateway);
  await assertRpcBindHost(gateway);
  return hosts;
}
