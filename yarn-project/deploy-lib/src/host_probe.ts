import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';

import { DescribeInstancesCommand, EC2Client } from '@aws-sdk/client-ec2';

/** The registrar's view of a booting fleet host: where it is, and when its enclave answers. */

/** Fleet hosts have no public address — every caller reaches them from inside the VPC. */
export async function resolveInstancePrivateIp(ec2: EC2Client, instanceId: string): Promise<string> {
  const { Reservations } = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
  const instance = Reservations?.[0]?.Instances?.[0];
  const ip = instance?.PrivateIpAddress;
  if (!ip) {
    throw new Error(`instance ${instanceId} has no private IP (state=${instance?.State?.Name})`);
  }
  return ip;
}

/**
 * Wait until the enclave behind `url` answers, and return its attestation. The host's user-data
 * pulls the EIF + boot bundle and starts the enclave before the proxy is even listening, so first
 * boot takes minutes. `getAttestation` is the liveness probe: it is the one plaintext RPC, and an
 * answer proves the whole path (proxy, vsock bridge, enclave) rather than just the proxy being up.
 */
export async function waitForEnclave(url: string, timeoutMs: number, probeTimeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no attempt made';
  while (Date.now() < deadline) {
    try {
      return await fetchUnverifiedAttestation(url, probeTimeoutMs);
    } catch (err) {
      lastError = (err as Error).message;
    }
    await new Promise(r => setTimeout(r, 10_000));
  }
  throw new Error(`enclave at ${url} never answered within ${timeoutMs}ms (last error: ${lastError})`);
}
