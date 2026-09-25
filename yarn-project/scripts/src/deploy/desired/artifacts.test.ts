import { expect, test } from '@jest/globals';

import { PUBLIC_RELAYER_REPOSITORY, pinnedRepository } from './artifacts.js';

const ecr = '123456789012.dkr.ecr.us-east-1.amazonaws.com/oxide-relayer';
const digest = `sha256:${'a'.repeat(64)}`;

test('a relayer can pin an image in the environment ECR or a public release', () => {
  expect(pinnedRepository('relayer', `${ecr}@${digest}`, ecr)).toBe(ecr);
  expect(pinnedRepository('relayer', `${PUBLIC_RELAYER_REPOSITORY}@${digest}`, ecr)).toBe(PUBLIC_RELAYER_REPOSITORY);
});

test('a pin in another repository is rejected', () => {
  expect(() => pinnedRepository('relayer', `docker.io/someone/oxide-relayer@${digest}`, ecr)).toThrow(
    'different repository',
  );
  const proxyEcr = '123456789012.dkr.ecr.us-east-1.amazonaws.com/oxide-tee-proxy';
  expect(() => pinnedRepository('proxy', `${PUBLIC_RELAYER_REPOSITORY}@${digest}`, proxyEcr)).toThrow(
    'different repository',
  );
});
