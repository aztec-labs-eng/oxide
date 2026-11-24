import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { getContractClassFromArtifact } from '@aztec-labs/stdlib/contract';

import { readFileSync } from 'node:fs';

import { requireValue, run } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import { type CatalogRef, catalogBytesRef, catalogPath, publishCatalogBytes } from '../lib/s3_catalog_store.js';

const artifactName = (digest: string) => `${digest}/OxideToken.json`;

// The built token artifact, which must have the class of the deployed token, and the catalog directory that holds it.
async function l2TokenArtifactObject(file: string, expectedClassId: string) {
  requireValue(/^0x[0-9a-f]{64}$/.test(expectedClassId), 'invalid expected L2 token class ID');
  const bytes = readFileSync(file);
  const artifact = loadContractArtifact(JSON.parse(bytes.toString('utf8')) as NoirCompiledContract);
  requireValue(artifact.name === 'OxideToken', 'artifact is not OxideToken');
  const classId = (await getContractClassFromArtifact(artifact)).id.toString();
  requireValue(classId === expectedClassId, `artifact class ID ${classId} differs from ${expectedClassId}`);
  return { prefix: catalogPath(deployEnvironment().name, 'artifacts/contracts/l2-token'), bytes, classId };
}

// The reference that publishL2TokenArtifact gives. This makes no request.
export async function l2TokenArtifactRef(
  file: string,
  expectedClassId: string,
): Promise<CatalogRef & { classId: string }> {
  const { prefix, bytes, classId } = await l2TokenArtifactObject(file, expectedClassId);
  return { ...catalogBytesRef(prefix, bytes, artifactName), classId };
}

// Publishes the built token artifact, which must have the class of the deployed token.
export async function publishL2TokenArtifact(
  file: string,
  bucket: string,
  expectedClassId: string,
): Promise<CatalogRef & { classId: string }> {
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const { name: environment, accountId } = deployEnvironment();
  const account = run('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']).stdout.trim();
  requireValue(account === accountId, `AWS account ${account} is not the ${environment} account ${accountId}`);
  const { prefix, bytes, classId } = await l2TokenArtifactObject(file, expectedClassId);
  return { ...publishCatalogBytes(bucket, prefix, bytes, artifactName), classId };
}
