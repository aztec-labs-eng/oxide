import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { afterEach, expect, jest, test } from '@jest/globals';

import { publicGenerationDocument } from './public_document.js';

const storage = {
  accountId: '482881544723',
  region: 'eu-west-2',
  credentials: () => Promise.resolve({ accessKeyId: 'test', secretAccessKey: 'test' }),
  bucketFact: '/obsidion/staging/facts/config-service/bucket',
  key: 'profiles/staging-gen-fresh.json',
};
afterEach(() => {
  jest.restoreAllMocks();
});
for (const status of [403, 404]) {
  test(`HTTP ${status} is absent only after an owner-bound storage read returns NoSuchKey`, async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status }));
    jest
      .spyOn(SSMClient.prototype, 'send')
      .mockImplementation(() => Promise.resolve({ Parameter: { Value: 'profiles' } }) as any);
    const s3 = jest.spyOn(S3Client.prototype, 'send').mockImplementation((command: any) => {
      expect(command).toBeInstanceOf(GetObjectCommand);
      expect(command.input).toEqual({ Bucket: 'profiles', Key: storage.key, ExpectedBucketOwner: storage.accountId });
      return Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' })) as any;
    });
    expect(await publicGenerationDocument('https://example.test/profile.json', storage)).toBeNull();
    s3.mockImplementation(() => Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDenied' })) as any);
    await expect(publicGenerationDocument('https://example.test/profile.json', storage)).rejects.toThrow('denied');
    s3.mockImplementation(() => Promise.resolve({}) as any);
    await expect(publicGenerationDocument('https://example.test/profile.json', storage)).rejects.toThrow(
      'stored document exists',
    );
  });
}
test('successful public delivery does not need storage credentials', async () => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('profile'));
  const s3 = jest.spyOn(S3Client.prototype, 'send');
  expect(await publicGenerationDocument('https://example.test/profile.json', storage)).toEqual(Buffer.from('profile'));
  expect(s3).not.toHaveBeenCalled();
});
test('unrelated public errors and network failures are not absence evidence', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 500 }));
  await expect(publicGenerationDocument('https://example.test/profile.json', storage)).rejects.toThrow('HTTP 500');
  fetch.mockRejectedValue(new Error('network'));
  await expect(publicGenerationDocument('https://example.test/profile.json', storage)).rejects.toThrow('network');
});
