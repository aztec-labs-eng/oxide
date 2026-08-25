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
  // Registration is what admits the instance; a fresh one is HEALTHY by default, so this flip only
  // corrects a re-admitted instance the probe had downgraded. Best-effort on purpose: Cloud Map's
  // health API transiently 404s a service whose registration just landed, and losing an already-
  // registered enclave over a corrective write would be absurd — the probe re-asserts health anyway.
  try {
    await client.send(
      new UpdateInstanceCustomHealthStatusCommand({ ServiceId: serviceId, InstanceId: instanceId, Status: 'HEALTHY' }),
    );
  } catch (err) {
    console.warn(`custom health flip for ${instanceId} failed (registration stands): ${(err as Error).message}`);
  }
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
  return (Instances ?? [])
    .filter(i => i.Attributes?.DRAINING !== 'true')
    .flatMap(i => i.Attributes?.TEE_ADDRESS?.toLowerCase() ?? []);
}

/** Routable enclave count, as the router sees it. */
export async function routableInstanceCount(
  client: ServiceDiscoveryClient,
  namespaceName: string,
  serviceName: string,
): Promise<number> {
  return (await routableTeeAddresses(client, namespaceName, serviceName)).length;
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
