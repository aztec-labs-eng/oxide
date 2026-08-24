import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';

import type { Preconditions } from '../env_graph.js';
import { deployConfigFor } from '../infra_config.js';

export const preconditions: Preconditions = ({ env }) => {
  const { account_id: accountId, region } = deployConfigFor('world').environments[env].aws;
  const bucket = `oxide-infra-tfstate-${accountId}`;
  return [
    {
      name: `remote state bucket ${bucket} is accessible`,
      async check() {
        try {
          await new S3Client({ region }).send(new HeadBucketCommand({ Bucket: bucket }));
          return undefined;
        } catch {
          return (
            `${bucket} does not exist or is not accessible; run ` +
            `\`oxide state provision --env ${env}\`. Production may instead be provisioned by the platform owner.`
          );
        }
      },
    },
  ];
};
