import { readFileSync } from 'node:fs';
import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { catalogPath, publishCatalogBytes } from './catalog.js';
import { requireValue, run } from './lib/commands.js';
import { bucketPattern } from './release_schema.js';

export async function publishL2TokenArtifact(args: string[]): Promise<void> {
  const [file, bucket, expectedClassId, ...extra] = args;
  requireValue(file && bucket && expectedClassId && extra.length === 0,
    'usage: publish_l2_token_artifact ARTIFACT_FILE RELEASES_BUCKET EXPECTED_CLASS_ID');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  requireValue(/^0x[0-9a-f]{64}$/.test(expectedClassId), 'invalid expected L2 token class ID');

  const region = process.env.AWS_REGION ?? 'eu-west-2';
  requireValue(region === 'eu-west-2', 'TEE releases are scoped to eu-west-2');
  const account = run('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']).stdout.trim();
  requireValue(account === '537528034684', `unexpected AWS account ${account}`);

  const bytes = readFileSync(file);
  const artifact = loadContractArtifact(JSON.parse(bytes.toString('utf8')) as NoirCompiledContract);
  requireValue(artifact.name === 'OxideToken', 'artifact is not OxideToken');
  const classId = (await getContractClassFromArtifact(artifact)).id.toString();
  requireValue(classId === expectedClassId, `artifact class ID ${classId} differs from ${expectedClassId}`);

  const ref = publishCatalogBytes(bucket, catalogPath('dev', 'artifacts/contracts/l2-token'),
    bytes, digest => `${digest}/OxideToken.json`, region);
  console.log(JSON.stringify({ ...ref, classId }, null, 2));
}
