import { afterEach, expect, jest, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkedFile } from './adopted_label.js';
import type { DesiredContext } from './context.js';
import { Resources } from './resources.js';

jest.unstable_mockModule('./adopted_label.js', () => ({ checkedFile }));
const classId = `0x${'11'.repeat(32)}`;
const calls: { operation: string; input: Record<string, unknown> }[] = [];
let stored: Buffer | undefined;
jest.unstable_mockModule('@aztec/aztec.js/abi', () => ({ loadContractArtifact: (value: unknown) => value }));
jest.unstable_mockModule('@aztec/stdlib/contract', () => ({
  getContractClassFromArtifact: () => Promise.resolve({ id: { toString: () => classId } }),
}));
jest.unstable_mockModule('@oxide/deploy-lib/credentials.js', () => ({ cliCredentialProvider: () => undefined }));
jest.unstable_mockModule('@aws-sdk/client-s3', () => ({
  GetObjectCommand: class {
    operation = 'get';
    constructor(public input: Record<string, unknown>) {}
  },
  PutObjectCommand: class {
    operation = 'put';
    constructor(public input: Record<string, unknown>) {}
  },
  S3Client: class {
    destroy() {}
    send(command: { operation: string; input: Record<string, unknown> }) {
      calls.push(command);
      if (command.operation === 'put') {
        stored = command.input.Body as Buffer;
        return Promise.resolve({});
      }
      if (!stored) {
        throw Object.assign(new Error('absent'), { name: 'NoSuchKey' });
      }
      return Promise.resolve({ Body: { transformToByteArray: () => Promise.resolve(stored) } });
    }
  },
}));
const { addCanonicalArtifacts } = await import('./canonical_artifacts.js');
const directories: string[] = [];
afterEach(() => {
  directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
  calls.length = 0;
  stored = undefined;
  jest.restoreAllMocks();
});
async function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'canonical-artifact-'));
  directories.push(directory);
  const bytes = Buffer.from('{}');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path.join(directory, 'artifact.json'), bytes);
  const context = {
    spec: {
      zkMoney: {
        target: 'canonical-staging',
        accountId: '482881544723',
        region: 'eu-west-2',
        storage: { profileBucket: 'profiles' },
        artifacts: {
          [classId]: { file: 'artifact.json', sha256, url: `https://cdn.staging.zk.money/artifacts/${sha256}.json` },
        },
      },
    },
  } as unknown as DesiredContext;
  const resources = new Resources();
  await addCanonicalArtifacts(resources, context, directory, 'wallet');
  return { directory, bytes, resource: [...resources.byId.values()][0]! };
}
test('publishes checked bytes conditionally and requires exact public delivery', async () => {
  const { resource, bytes } = await fixture();
  expect((await resource.observe()).complete).toBe(false);
  await resource.apply!();
  const write = calls.find(call => call.operation === 'put')!;
  expect(write.input).toMatchObject({ IfNoneMatch: '*', ExpectedBucketOwner: '482881544723', Body: bytes });
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes));
  expect((await resource.observe()).complete).toBe(true);
  expect(calls.filter(call => call.operation === 'put')).toHaveLength(1);
});
test('does not accept overwritten immutable storage or changed local bytes', async () => {
  const { resource, directory } = await fixture();
  stored = Buffer.from('other');
  await expect(resource.observe()).rejects.toThrow('different bytes');
  writeFileSync(path.join(directory, 'artifact.json'), 'changed');
  await expect(resource.apply!()).rejects.toThrow('changed');
  expect(calls.filter(call => call.operation === 'put')).toHaveLength(0);
});
test('storage success alone does not count as public delivery', async () => {
  const { resource, bytes } = await fixture();
  stored = bytes;
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('wrong'));
  await expect(resource.observe()).rejects.toThrow('CDN delivery differs');
});
