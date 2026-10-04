// Print the shared TEE host AMI for TARGET_ENVIRONMENT after checking its owner and platform.
//   TARGET_ENVIRONMENT=dev corepack yarn deploy resolve_tee_host_ami [--ami-id ami-REVIEWED_ID]
import { aws, checkAccount, environmentFacts, environmentSsmRoot } from '../lib/aws_param_helpers.js';

const amiPattern = /^ami-[a-f0-9]{8,17}$/;

function resolveOverride(args: string[]): string | undefined {
  if (args.length === 0) return undefined;
  if (args.length !== 2 || args[0] !== '--ami-id' || !amiPattern.test(args[1] ?? '')) {
    throw new Error('Usage: resolve_tee_host_ami [--ami-id ami-REVIEWED_ID]');
  }
  return args[1]!;
}

export function resolveTeeHostAmi(args: string[]): string {
  const override = resolveOverride(args);
  const environment = process.env.TARGET_ENVIRONMENT ?? '';
  const { accountId, region } = environmentFacts(environment);
  checkAccount(environment);

  const amiId =
    override ??
    aws<{ Parameter?: { Value?: string } }>(environment, [
      'ssm',
      'get-parameter',
      '--name',
      `${environmentSsmRoot(environment)}/shared/tee-host/ami`,
    ]).Parameter?.Value;
  if (typeof amiId !== 'string' || !amiPattern.test(amiId)) {
    throw new Error('Shared TEE host SSM parameter does not contain a valid AMI ID');
  }

  const images = aws<{ Images?: Record<string, unknown>[] }>(environment, [
    'ec2',
    'describe-images',
    '--image-ids',
    amiId,
  ]).Images;
  const image = Array.isArray(images) && images.length === 1 ? images[0] : undefined;
  if (
    image?.ImageId !== amiId ||
    image.OwnerId !== accountId ||
    image.State !== 'available' ||
    image.Architecture !== 'x86_64' ||
    image.VirtualizationType !== 'hvm' ||
    image.ImageType !== 'machine' ||
    image.RootDeviceType !== 'ebs' ||
    image.Public !== false
  ) {
    throw new Error(
      `AMI ${amiId} is not an available private x86_64 host image owned by account ${accountId} in ${region}`,
    );
  }
  return amiId;
}

export function resolveTeeHostAmiCommand(args: string[]): void {
  console.log(resolveTeeHostAmi(args));
}
