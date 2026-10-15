import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { getContractClassFromArtifact } from '@aztec-labs/stdlib/contract';

import { readFileSync } from 'node:fs';

import { requireValue, run } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import { catalogPath, publishCatalogBytes } from '../lib/s3_catalog_store.js';

export async function publishL2TokenArtifact(args: string[]): Promise<void> {
  const [file, bucket, expectedClassId, ...extra] = args;
  requireValue(
    file && bucket && expectedClassId && extra.length === 0,
    'usage: publish_l2_token_artifact ARTIFACT_FILE RELEASES_BUCKET EXPECTED_CLASS_ID',
  );
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  requireValue(/^0x[0-9a-f]{64}$/.test(expectedClassId), 'invalid expected L2 token class ID');

  const { name: environment, accountId } = deployEnvironment();
  const account = run('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']).stdout.trim();
  requireValue(account === accountId, `AWS account ${account} is not the ${environment} account ${accountId}`);

  const bytes = readFileSync(file);
  const artifact = loadContractArtifact(JSON.parse(bytes.toString('utf8')) as NoirCompiledContract);
  requireValue(artifact.name === 'OxideToken', 'artifact is not OxideToken');
  const classId = (await getContractClassFromArtifact(artifact)).id.toString();
  requireValue(classId === expectedClassId, `artifact class ID ${classId} differs from ${expectedClassId}`);

  const ref = publishCatalogBytes(
    bucket,
    catalogPath(environment, 'artifacts/contracts/l2-token'),
    bytes,
    digest => `${digest}/OxideToken.json`,
  );
  console.log(JSON.stringify({ ...ref, classId }, null, 2));
}
