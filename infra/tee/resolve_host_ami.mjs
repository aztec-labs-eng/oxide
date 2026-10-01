#!/usr/bin/env node
// Print the shared TEE host AMI for TARGET_ENVIRONMENT after checking its owner and platform.
//   TARGET_ENVIRONMENT=dev node infra/tee/resolve_host_ami.mjs [--ami-id ami-REVIEWED_ID]
import { aws, checkAccount, environmentFacts } from '../root/scripts/deploy_env.mjs';

const amiPattern = /^ami-[a-f0-9]{8,17}$/;

function resolveOverride(args) {
  if (args.length === 0) return undefined;
  if (args.length !== 2 || args[0] !== '--ami-id' || !amiPattern.test(args[1])) {
    throw new Error('Usage: node infra/tee/resolve_host_ami.mjs [--ami-id ami-REVIEWED_ID]');
  }
  return args[1];
}

function main(args) {
  const override = resolveOverride(args);
  const environment = process.env.TARGET_ENVIRONMENT;
  const { accountId, region } = environmentFacts(environment);
  checkAccount(environment);

  const amiId = override ?? aws(environment, [
    'ssm', 'get-parameter', '--name', `/oxide/${environment}/shared/tee-host/ami`,
  ]).Parameter?.Value;
  if (typeof amiId !== 'string' || !amiPattern.test(amiId)) {
    throw new Error('Shared TEE host SSM parameter does not contain a valid AMI ID');
  }

  const images = aws(environment, ['ec2', 'describe-images', '--image-ids', amiId]).Images;
  const image = Array.isArray(images) && images.length === 1 ? images[0] : undefined;
  if (image?.ImageId !== amiId || image.OwnerId !== accountId ||
      image.State !== 'available' || image.Architecture !== 'x86_64' ||
      image.VirtualizationType !== 'hvm' || image.ImageType !== 'machine' ||
      image.RootDeviceType !== 'ebs' || image.Public !== false) {
    throw new Error(`AMI ${amiId} is not an available private x86_64 host image owned by account ${accountId} in ${region}`);
  }
  process.stdout.write(`${amiId}\n`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
