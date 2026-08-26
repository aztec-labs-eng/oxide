import {
  DeregisterInstanceCommand,
  DiscoverInstancesCommand,
  GetOperationCommand,
  ListInstancesCommand,
  RegisterInstanceCommand,
  ServiceDiscoveryClient,
  UpdateInstanceCustomHealthStatusCommand,
} from '@aws-sdk/client-servicediscovery';

/**
 * Cloud Map admission for fleet enclaves. An instance appears here only after its enclave is
 * registered on L1 and consumed on L2 — presence + HEALTHY is the router's "safe to hand out"
 * signal. The instance id is the EC2 instance id; TEE_ADDRESS carries the enclave identity the
 * router resolves `x-oxide-tee` against.
 */

export interface TeeInstanceRecord {
  ip: string;
  port: number;
  teeAddress: string;
}

const HEALTH_UPDATE_ATTEMPTS = 30;
const HEALTH_UPDATE_RETRY_MS = 1_000;

export async function admitInstance(
  client: ServiceDiscoveryClient,
  serviceId: string,
  instanceId: string,
  record: TeeInstanceRecord,
): Promise<void> {
  const { OperationId } = await client.send(
    new RegisterInstanceCommand({
      ServiceId: serviceId,
      InstanceId: instanceId,
      Attributes: {
        AWS_INSTANCE_IPV4: record.ip,
        AWS_INSTANCE_PORT: String(record.port),
        TEE_ADDRESS: record.teeAddress.toLowerCase(),
      },
    }),
  );
  await waitForOperation(client, OperationId);
  // Cloud Map can transiently 404 a registration immediately after its operation reports success.
  // Admission is not complete until the router-visible health bit lands: letting the lifecycle hook
  // continue with UNKNOWN health creates an InService EC2 host that the router must reject forever.
  await markInstanceHealthy(client, serviceId, instanceId);
}

export async function markInstanceHealthy(
  client: ServiceDiscoveryClient,
  serviceId: string,
  instanceId: string,
  attempts = HEALTH_UPDATE_ATTEMPTS,
  retryMs = HEALTH_UPDATE_RETRY_MS,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await client.send(
        new UpdateInstanceCustomHealthStatusCommand({
          ServiceId: serviceId,
          InstanceId: instanceId,
          Status: 'HEALTHY',
        }),
      );
      return;
    } catch (err) {
      if (!isCloudMapNotFound(err)) {
        throw err;
      }
      lastError = err;
      if (attempt < attempts) {
        await new Promise(resolve => setTimeout(resolve, retryMs));
      }
    }
  }
  throw new Error(
    `Cloud Map instance ${instanceId} did not become health-addressable after ${attempts} attempts: ` +
      `${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

export async function removeAllInstances(client: ServiceDiscoveryClient, serviceId: string): Promise<number> {
  const instanceIds: string[] = [];
  let nextToken: string | undefined;
  do {
    let page;
    try {
      page = await client.send(
        new ListInstancesCommand({ ServiceId: serviceId, NextToken: nextToken, MaxResults: 100 }),
      );
    } catch (err) {
      if (isCloudMapNotFound(err)) {
        return 0;
      }
      throw err;
    }
    for (const inst of page.Instances ?? []) {
      if (inst.Id) {
        instanceIds.push(inst.Id);
      }
    }
    nextToken = page.NextToken;
  } while (nextToken);

  let removed = 0;
  for (const instanceId of instanceIds) {
    try {
      const { OperationId } = await client.send(
        new DeregisterInstanceCommand({ ServiceId: serviceId, InstanceId: instanceId }),
      );
      await waitForOperation(client, OperationId);
      removed++;
    } catch (err) {
      // A prior teardown attempt or the instance's drain agent may have won the same race.
      if (!isCloudMapNotFound(err)) {
        throw err;
      }
    }
  }
  return removed;
}

function isCloudMapNotFound(err: unknown): boolean {
  const name = (err as { name?: string }).name ?? '';
  return (
    name === 'ServiceNotFound' ||
    name === 'ServiceNotFoundException' ||
    name === 'InstanceNotFound' ||
    name === 'InstanceNotFoundException'
  );
}

/** Healthy (registered + admitted) enclave identities, as the router sees them. */
export async function routableTeeAddresses(
  client: ServiceDiscoveryClient,
  namespaceName: string,
  serviceName: string,
): Promise<string[]> {
  const { Instances } = await client.send(
    new DiscoverInstancesCommand({
      NamespaceName: namespaceName,
      ServiceName: serviceName,
      HealthStatus: 'HEALTHY',
      MaxResults: 1000,
    }),
  );
  return (
    (Instances ?? [])
      // AWS can return UNKNOWN records even when HealthStatus=HEALTHY was requested. Recheck the
      // response instead of treating the request filter as a postcondition.
      .filter(i => i.HealthStatus === 'HEALTHY' && i.Attributes?.DRAINING !== 'true')
      .flatMap(i => i.Attributes?.TEE_ADDRESS?.toLowerCase() ?? [])
  );
}

/** Routable enclave count, as the router sees it. */
export async function routableInstanceCount(
  client: ServiceDiscoveryClient,
  namespaceName: string,
  serviceName: string,
): Promise<number> {
  return (await routableTeeAddresses(client, namespaceName, serviceName)).length;
}

export async function waitForRoutableInstances(
  client: ServiceDiscoveryClient,
  namespaceName: string,
  serviceName: string,
  minimum: number,
  timeoutMs: number,
  log: (message: string) => void,
  pollMs = 10_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const count = await routableInstanceCount(client, namespaceName, serviceName);
    log(`Cloud Map ${serviceName}: ${count}/${minimum} healthy routable`);
    if (count >= minimum) {
      return count;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Cloud Map service ${namespaceName}/${serviceName} has ${count}/${minimum} healthy routable instances ` +
          `after ${Math.round(timeoutMs / 1_000)}s.`,
      );
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

async function waitForOperation(client: ServiceDiscoveryClient, operationId: string | undefined): Promise<void> {
  if (!operationId) {
    return;
  }
  for (let i = 0; i < 30; i++) {
    const { Operation } = await client.send(new GetOperationCommand({ OperationId: operationId }));
    if (Operation?.Status === 'SUCCESS') {
      return;
    }
    if (Operation?.Status === 'FAIL') {
      throw new Error(`Cloud Map operation ${operationId} failed: ${Operation.ErrorMessage}`);
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error(`Cloud Map operation ${operationId} did not complete in time`);
}
