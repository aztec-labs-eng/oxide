import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { type Env, ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { AutoScalingClient, DescribeAutoScalingGroupsCommand } from '@aws-sdk/client-auto-scaling';
import { GetFunctionCommand, LambdaClient } from '@aws-sdk/client-lambda';

import { ensureImageDetails } from '../ensure_image.js';
import { runTerraform } from '../terraform.js';

const REGISTRAR_TARGET = 'aws_lambda_function.registrar';

export async function rolloutRegistrar(opts: { env: Env; version: string }): Promise<void> {
  const state = ProtocolVersionState.forEnv(opts.env, opts.version);
  const [fleet, registrarUri, pcr0] = await Promise.all([state.getFleet(), state.ecrRegistrarUri(), state.getPcr0()]);
  if (!fleet || !pcr0) {
    throw new Error(`registrar rollout requires an existing '${opts.version}' fleet and PCR0.`);
  }

  const image = ensureImageDetails({ name: 'tee-registrar', remoteUri: registrarUri, force: true });
  console.log(`Registrar image: ${image.image} (${image.digest})`);

  const profile = profileFor(opts.env);
  const bundleS3Key = fleet.bundleS3Key ?? fleet.eifS3Key.replace(/oxide-tee\.eif$/, 'boot-bundle.tar.gz');
  runTerraform({
    root: 'protocol',
    env: opts.env,
    version: opts.version,
    targets: [REGISTRAR_TARGET],
    // Non-registrar values satisfy the root's required variables but remain outside the targeted plan.
    // prettier-ignore
    vars: {
      'env_name': opts.env,
      'version_name': opts.version,
      'instance_type': process.env.OXIDE_FLEET_INSTANCE_TYPE ?? profile.teeFleet.instanceType,
      'max_size': profile.teeFleet.maxSize,
      'min_capacity': profile.teeFleet.minCapacity,
      'router_count': profile.teeFleet.routerCount,
      'drain_grace_seconds': profile.teeFleet.drainGraceSeconds,
      'deregister_settle_seconds': profile.teeFleet.deregisterSettleSeconds,
      'fee_juice_low_threshold': profile.teeFleet.feeJuiceLowThreshold,
      'eif_s3_key': fleet.eifS3Key,
      'eif_sha256': fleet.eifSha256,
      'bundle_s3_key': bundleS3Key,
      'proxy_image': fleet.proxyImage ?? image.image,
      'router_image': fleet.routerImage ?? image.image,
      'registrar_image': image.image,
    },
  });

  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
  await verifyRegistrarImage(region, fleet.registrarLambdaName, image.image, image.digest);
  await state.setFleet({ ...fleet, bundleS3Key, registrarImage: image.image });
  if ((await state.getPcr0()) !== pcr0) {
    throw new Error(`registrar rollout changed the recorded PCR0 for '${opts.version}'; stop and investigate.`);
  }

  const held = await pendingLaunchHolds(region, fleet.asgName);
  console.log(`Registrar rollout complete; Lambda resolved ${image.digest}. PCR0 remains ${pcr0}.`);
  if (held.length > 0) {
    console.log(`Launch-hook-held hosts remain: ${held.join(' ')}.`);
    console.log(
      `Recycle them through the supported drain: oxide protocol deploy --env ${opts.env} ` +
        `--version ${opts.version} --only fleet-launch --yes`,
    );
  }
}

async function verifyRegistrarImage(
  region: string,
  functionName: string,
  image: string,
  digest: string,
): Promise<void> {
  const lambda = new LambdaClient({ region, credentials: cliCredentialProvider() });
  const expected = `${image.slice(0, image.lastIndexOf(':'))}@${digest}`;
  for (let attempt = 1; attempt <= 30; attempt++) {
    const response = await lambda.send(new GetFunctionCommand({ FunctionName: functionName }));
    const configuration = response.Configuration;
    if (configuration?.LastUpdateStatus === 'Failed') {
      throw new Error(
        `registrar Lambda update failed: ${configuration.LastUpdateStatusReason ?? 'AWS gave no reason'}`,
      );
    }
    if (configuration?.State === 'Active' && configuration.LastUpdateStatus === 'Successful') {
      const actual = response.Code?.ResolvedImageUri;
      if (actual !== expected) {
        throw new Error(`registrar Lambda resolved ${actual ?? '(missing)'}, expected ${expected}`);
      }
      return;
    }
    if (attempt < 30) {
      await new Promise(resolve => setTimeout(resolve, 5_000));
    }
  }
  throw new Error(`registrar Lambda ${functionName} did not finish updating within 150 seconds.`);
}

async function pendingLaunchHolds(region: string, asgName: string): Promise<string[]> {
  const asg = new AutoScalingClient({ region, credentials: cliCredentialProvider() });
  const response = await asg.send(new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [asgName] }));
  return (response.AutoScalingGroups?.[0]?.Instances ?? []).flatMap(instance =>
    instance.InstanceId && instance.LifecycleState === 'Pending:Wait' ? [instance.InstanceId] : [],
  );
}
