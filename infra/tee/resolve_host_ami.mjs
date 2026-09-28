#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const region = 'eu-west-2';
const accountId = '537528034684';
const parameterName = '/oxide/dev/shared/tee-host/ami';
const amiPattern = /^ami-[a-f0-9]{8,17}$/;

function aws(args) {
  return JSON.parse(execFileSync('aws', [
    ...args, '--region', region, '--no-cli-pager', '--output', 'json',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

function resolveOverride(args) {
  if (args.length === 0) return undefined;
  if (args.length !== 2 || args[0] !== '--ami-id' || !amiPattern.test(args[1])) {
    throw new Error('Usage: node infra/tee/resolve_host_ami.mjs [--ami-id ami-REVIEWED_ID]');
  }
  return args[1];
}

function main(args) {
  const override = resolveOverride(args);
  const identity = aws(['sts', 'get-caller-identity']);
  if (identity.Account !== accountId) {
    throw new Error(`AWS credentials must target dev account ${accountId}`);
  }

  const amiId = override ?? aws([
    'ssm', 'get-parameter', '--name', parameterName,
  ]).Parameter?.Value;
  if (typeof amiId !== 'string' || !amiPattern.test(amiId)) {
    throw new Error('Shared TEE host SSM parameter does not contain a valid AMI ID');
  }

  const images = aws(['ec2', 'describe-images', '--image-ids', amiId]).Images;
  const image = Array.isArray(images) && images.length === 1 ? images[0] : undefined;
  if (image?.ImageId !== amiId || image.OwnerId !== accountId ||
      image.State !== 'available' || image.Architecture !== 'x86_64' ||
      image.VirtualizationType !== 'hvm' || image.ImageType !== 'machine' ||
      image.RootDeviceType !== 'ebs' || image.Public !== false) {
    throw new Error(`AMI ${amiId} is not an available private x86_64 host image owned by dev account ${accountId} in ${region}`);
  }
  process.stdout.write(`${amiId}\n`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
