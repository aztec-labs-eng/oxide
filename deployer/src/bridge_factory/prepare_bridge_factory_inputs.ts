import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  address,
  output,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  stringField,
} from '../lib/commands.js';
import { deployEnvironment, environmentChain, environmentName } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { oxideConstant } from '../lib/oxide_constants.js';
import { bucketPattern, parseMeasurements, pcr0Hash } from '../lib/release_schema.js';
import { type CatalogRef, catalogPath, fetchCatalogJson, parseCatalogRef } from '../lib/s3_catalog_store.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import {
  bridgeFactorySeedFile,
  bridgeFactorySeedSha256,
  parseBridgeFactorySeedDocument,
} from './parse_bridge_factory_seed.js';

export type HostMeasurement = { ref: CatalogRef; pcr0: string; pcr0Hash: string };

// The PCR0 of the host release revision `value` names. A bridge factory pins the revision by reference and the
// measurement by value: the host release is an artifact, not a unit.
export function hostMeasurement(bucket: string, environment: string, value: unknown): HostMeasurement {
  const ref = parseCatalogRef(value, environment, 'deployments/host/');
  const host = record(fetchCatalogJson(bucket, ref), 'host release');
  requireValue(host.environment === environment, 'host release belongs to another environment');
  requireValue(
    ref.path === catalogPath(environment, `deployments/host/${String(host.hostReleaseId)}/${ref.sha256}.json`),
    'host release reference is not a host release revision',
  );
  const pcr0 = parseMeasurements(host.measurements).PCR0.toLowerCase();
  return { ref, pcr0, pcr0Hash: pcr0Hash(pcr0) };
}

// host_release_pcr0 RELEASES_BUCKET: prints the PCR0 of the host release that HOST_RELEASE_REFERENCE names, for a run
// that did not build its host release.
export function hostReleasePcr0(args: string[]): void {
  const [bucket, ...extra] = args;
  requireValue(bucket && extra.length === 0, 'usage: host_release_pcr0 RELEASES_BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const reference = stringField(process.env.HOST_RELEASE_REFERENCE, 'HOST_RELEASE_REFERENCE');
  console.log(hostMeasurement(bucket, deployEnvironment().name, parseJson(reference, 'HOST_RELEASE_REFERENCE')).pcr0);
}

// prepare_bridge_factory_inputs BRIDGE_FACTORY_ID ENVIRONMENT OUTPUT_FILE RELEASES_BUCKET: writes the Etherplan
// variables of one bridge factory and prints its deploy inputs. The inputs are the environment's L1 and Registry
// from environments/profiles/<environment>.json, the factory's seed, the rollup the Registry knows for the seed's
// rollup version, and the PCR0 of the host release in HOST_RELEASE_REFERENCE: the release that the deploy run built.
export function prepareBridgeFactoryInputs(args: string[]): void {
  const [idArg, environment, outputFile, bucket, ...extra] = args;
  requireValue(
    idArg && environment && outputFile && bucket && extra.length === 0,
    'usage: prepare_bridge_factory_inputs BRIDGE_FACTORY_ID ENVIRONMENT OUTPUT_FILE RELEASES_BUCKET',
  );
  requireValue(environmentName.test(environment), 'Invalid environment');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  requireValue(
    !output('git', ['status', '--porcelain', '--untracked-files=all']),
    'Bridge factory deployment requires a clean, committed source tree',
  );
  const destination = requireIgnoredOutput(outputFile, 'Generated bridge factory variables');

  const id = parseUnitId('bridgeFactory', idArg);
  const mixer = etherplanMixer(environment, 'bridgeFactory', id);
  const seedFile = bridgeFactorySeedFile(environment, id);
  const document = parseBridgeFactorySeedDocument(parseJson(readFileSync(seedFile), 'bridge factory seed'));
  const seed = document.deployment;
  const hostReference = stringField(process.env.HOST_RELEASE_REFERENCE, 'HOST_RELEASE_REFERENCE');
  const host = hostMeasurement(bucket, environment, parseJson(hostReference, 'HOST_RELEASE_REFERENCE'));
  const chain = environmentChain(environment);
  const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
  const owner = stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
  const l2Recipient = `0x${oxideConstant('TEE_REGISTRY_L2_RECIPIENT').toString(16).padStart(64, '0')}`;

  const fields: [string, unknown][] = [
    ['mixer', mixer],
    ['chainId', chain.chainId],
    ['registryAddress', chain.registryAddress],
    ['registryCodeHash', chain.registryCodeHash],
    ['owner', owner],
    ['rollupVersion', seed.rollupVersion],
    ['inbox', l2.inbox],
    ['pcr0Hash', host.pcr0Hash],
    ['teeRegistryL2Recipient', l2Recipient],
  ];
  if (seed.teeAttestation) {
    fields.push(
      ['teeAttestationPinned', true],
      ['teeCertManagerAddress', seed.teeAttestation.certManager.address],
      ['teeCertManagerCodeHash', seed.teeAttestation.certManager.codeHash],
      ['teeNitroValidatorAddress', seed.teeAttestation.nitroValidator.address],
      ['teeNitroValidatorCodeHash', seed.teeAttestation.nitroValidator.codeHash],
    );
  }
  const contents = fields.map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join('\n') + '\n';
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, contents, { mode: 0o600 });
  console.log(
    JSON.stringify({
      environment,
      bridgeFactoryId: id,
      mixer,
      workspace: `${environment}__${id}`,
      owner,
      genesisHash: chain.genesisHash,
      rollupVersion: seed.rollupVersion,
      rollup: l2.rollup,
      seedSha256: bridgeFactorySeedSha256(document),
      varFile: destination,
      hostRelease: host.ref,
      pcr0: host.pcr0,
      pcr0Hash: host.pcr0Hash,
    }),
  );
}
