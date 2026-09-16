import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';

import type { DesiredContext } from './context.js';

export async function acquireApplyLock(context: DesiredContext, planDigest: string): Promise<() => Promise<void>> {
  const s3 = new S3Client({ region: context.spec.aws.region, credentials: context.credentials });
  const object = {
    Bucket: `oxide-infra-tfstate-${context.spec.aws.accountId}`,
    Key: `oxide-infra/${context.spec.environment}/desired/apply.tflock`,
  };
  const owner = { id: randomUUID(), planDigest, createdAt: new Date().toISOString() };
  try {
    await s3.send(
      new PutObjectCommand({
        ...object,
        Body: JSON.stringify(owner),
        IfNoneMatch: '*',
        ContentType: 'application/json',
      }),
    );
  } catch (error) {
    s3.destroy();
    if (error instanceof Error && ['PreconditionFailed', 'ConditionalRequestConflict'].includes(error.name)) {
      throw new Error(
        `Another apply owns s3://${object.Bucket}/${object.Key}. Confirm its process has stopped before removing that lock. Locks never expire automatically.`,
      );
    }
    throw error;
  }
  return async () => {
    try {
      const current = await s3.send(new GetObjectCommand(object));
      if (!current.Body || JSON.parse(await current.Body.transformToString()).id !== owner.id || !current.ETag) {
        throw new Error('The apply lock changed owner. It was not removed.');
      }
      await s3.send(new DeleteObjectCommand({ ...object, IfMatch: current.ETag }));
    } finally {
      s3.destroy();
    }
  };
}
