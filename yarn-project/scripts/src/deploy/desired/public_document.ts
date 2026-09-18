import type { CredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

export async function publicGenerationDocument(
  url: string,
  storage: { accountId: string; region: string; credentials: CredentialProvider; bucketFact: string; key: string },
): Promise<Buffer | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000), cache: 'no-store' });
  if (response.ok) {
    return Buffer.from(await response.arrayBuffer());
  }
  if (![403, 404].includes(response.status)) {
    throw new Error(`Frontend observation returned HTTP ${response.status}.`);
  }
  const ssm = new SSMClient(storage);
  const s3 = new S3Client(storage);
  try {
    const bucket = (await ssm.send(new GetParameterCommand({ Name: storage.bucketFact }))).Parameter?.Value;
    if (!bucket || bucket === 'NONE') {
      throw new Error('The frontend storage bootstrap is unavailable.');
    }
    try {
      const stored = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: storage.key, ExpectedBucketOwner: storage.accountId }),
      );
      await stored.Body?.transformToByteArray();
    } catch (error) {
      if (error instanceof Error && error.name === 'NoSuchKey') {
        return null;
      }
      throw error;
    }
    throw new Error(`Frontend observation returned HTTP ${response.status}, but the stored document exists.`);
  } finally {
    ssm.destroy();
    s3.destroy();
  }
}
