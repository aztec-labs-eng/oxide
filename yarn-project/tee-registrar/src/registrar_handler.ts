/**
 * Per-version registrar Lambda. EventBridge invokes it on the fleet ASG's launch lifecycle hook:
 * a new host is frozen in Pending:Wait until this function registers its enclave on L1, consumes
 * the signer on L2, and admits it to Cloud Map — only then does CONTINUE let traffic-eligible
 * InService happen. Registration signs with the dedicated registrar key, that just needs gas.
 *
 * Failure model: the registration flow is resumable, so a timed-out invocation is continued by
 * EventBridge's async retries. If retries exhaust, the hook times out and ABANDONs the instance —
 * the ASG terminates it and launches a fresh one.
 */

interface LifecycleDetail {
  EC2InstanceId: string;
  AutoScalingGroupName: string;
  LifecycleHookName: string;
  LifecycleTransition: string;
}

const PROXY_PORT = 8080;

export async function handler(event: { detail: LifecycleDetail }): Promise<void> {
  const invokedAt = performance.now();
  const detail = event.detail;
  if (detail.LifecycleTransition !== 'autoscaling:EC2_INSTANCE_LAUNCHING') {
    console.log(`ignoring transition ${detail.LifecycleTransition}`);
    return;
  }
  const envName = requireEnvVar('OXIDE_ENV');
  const version = requireEnvVar('OXIDE_VERSION');
  const cloudMapServiceId = requireEnvVar('OXIDE_CLOUDMAP_SERVICE_ID');
  const region = process.env.AWS_REGION ?? 'us-east-1';
  console.log(`accepted launch event for ${detail.EC2InstanceId}; loading runtime dependencies inside invocation.`);

  // Keep Lambda's strict initialization phase tiny. Start the lifecycle heartbeat before loading
  // the Aztec registration graph; dynamic imports are cached for warm retries.
  const { AutoScalingClient, CompleteLifecycleActionCommand, RecordLifecycleActionHeartbeatCommand } =
    await import('@aws-sdk/client-auto-scaling');
  const asg = new AutoScalingClient({ region });
  const heartbeat = async (): Promise<void> => {
    await asg
      .send(
        new RecordLifecycleActionHeartbeatCommand({
          AutoScalingGroupName: detail.AutoScalingGroupName,
          LifecycleHookName: detail.LifecycleHookName,
          InstanceId: detail.EC2InstanceId,
        }),
      )
      .catch(err => console.warn(`heartbeat failed: ${(err as Error).message}`));
  };
  await heartbeat();
  const timer = setInterval(() => void heartbeat(), 5 * 60 * 1000);

  try {
    const [
      { admitInstance },
      { hydrateProcessEnvFor, requireEnv },
      { publishFleetBalanceMetrics },
      { resolveInstancePrivateIp, waitForEnclave },
      { L1Lock, l1LockTable },
      { registerTeeInstance },
      { ProtocolVersionState },
      { DynamoDBClient },
      { EC2Client },
      { ServiceDiscoveryClient },
    ] = await Promise.all([
      import('@oxide/deploy-lib/cloudmap.js'),
      import('@oxide/deploy-lib/env.js'),
      import('@oxide/deploy-lib/fleet_balances.js'),
      import('@oxide/deploy-lib/host_probe.js'),
      import('@oxide/deploy-lib/l1_lock.js'),
      import('@oxide/deploy-lib/register_instance.js'),
      import('@oxide/deploy-lib/state.js'),
      import('@aws-sdk/client-dynamodb'),
      import('@aws-sdk/client-ec2'),
      import('@aws-sdk/client-servicediscovery'),
    ]);
    console.log(`runtime dependencies loaded in ${Math.round(performance.now() - invokedAt)}ms.`);

    const env = requireEnv(envName);
    const state = ProtocolVersionState.forEnv(env, version);
    // The registrar signs L1 txs with its own funded key; pin it before the hydrate.
    const registrarKeyArn = await state.signingKeyArn('tee-registrar');
    if (registrarKeyArn) {
      const address = await state.signingKeyAddress('tee-registrar');
      if (!address) {
        throw new Error(
          `${state.keyParam('tee-registrar', 'arn')} is set but ${state.keyParam('tee-registrar', 'address')} is not.`,
        );
      }
      process.env.OXIDE_L1_KMS_KEY_ID = registrarKeyArn;
      process.env.OXIDE_L1_KMS_ADDRESS = address;
    } else {
      process.env.L1_PRIVATE_KEY = await state.registrarKey();
    }
    await hydrateProcessEnvFor(env, version);

    // Gas gauges for the low-balance alarms; never blocks a registration.
    try {
      await publishFleetBalanceMetrics(env, version);
    } catch (err) {
      console.warn(`balance metrics skipped: ${(err as Error).message}`);
    }

    const ec2 = new EC2Client({ region });
    const cloudMap = new ServiceDiscoveryClient({ region });
    const ip = await resolveInstancePrivateIp(ec2, detail.EC2InstanceId);
    const url = `http://${ip}:${PROXY_PORT}/rpc`;
    console.log(`registering instance ${detail.EC2InstanceId} at ${url}`);

    await waitForEnclave(url, 10 * 60 * 1000);
    const l1Lock = new L1Lock(
      new DynamoDBClient({ region }),
      l1LockTable(env),
      `${detail.EC2InstanceId}#${globalThis.crypto.randomUUID()}`,
    );
    const { ethAddress } = await registerTeeInstance(url, { version, state, l1Lock });

    await admitInstance(cloudMap, cloudMapServiceId, detail.EC2InstanceId, {
      ip,
      port: PROXY_PORT,
      teeAddress: ethAddress,
    });
    console.log(`admitted ${ethAddress} to Cloud Map`);

    await asg
      .send(
        new CompleteLifecycleActionCommand({
          AutoScalingGroupName: detail.AutoScalingGroupName,
          LifecycleHookName: detail.LifecycleHookName,
          InstanceId: detail.EC2InstanceId,
          LifecycleActionResult: 'CONTINUE',
        }),
      )
      .catch(err => {
        // A retried invocation may find the hook already completed by the previous attempt.
        if ((err as { name?: string }).name !== 'ValidationError') {
          throw err;
        }
      });
    console.log(`instance ${detail.EC2InstanceId} in service as ${ethAddress}`);
  } finally {
    clearInterval(timer);
  }
}

function requireEnvVar(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(`${name} is required`);
  }
  return v;
}
