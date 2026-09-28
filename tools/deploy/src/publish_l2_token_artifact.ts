import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { requireValue, run } from './lib/commands.js';
import { bucketPattern } from './release_schema.js';
import { awsJson, downloadAndHash } from './s3.js';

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

  const digest = createHash('sha256').update(bytes).digest();
  const sha256 = digest.toString('hex');
  const checksum = digest.toString('base64');
  const key = `artifacts/l2-token/${sha256}/OxideToken.json`;
  const attempted = run('aws', ['s3api', 'put-object', '--bucket', bucket, '--key', key,
    '--body', file, '--content-type', 'application/json', '--checksum-sha256', checksum,
    '--if-none-match', '*', '--region', region, '--no-cli-pager'], { allowFailure: true });
  if (attempted.error) throw attempted.error;
  if (attempted.status !== 0 && !/PreconditionFailed|412/.test(attempted.stderr)) {
    throw new Error(attempted.stderr.trim());
  }

  const head = awsJson(region, ['head-object', '--bucket', bucket, '--key', key, '--checksum-mode', 'ENABLED']);
  const versionId = head.VersionId;
  requireValue(typeof versionId === 'string' && versionId.length > 0 && versionId !== 'null' &&
    head.ChecksumSHA256 === checksum, 'stored artifact checksum or version is invalid');
  const ref = { bucket, key, versionId, sha256 };
  requireValue((await downloadAndHash(region, ref)).sha256 === sha256, 'stored artifact bytes differ from local bytes');
  console.log(JSON.stringify({ ...ref, classId }, null, 2));
}
