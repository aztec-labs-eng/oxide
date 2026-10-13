import { keccak256 } from 'viem';

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { address, hex96, output, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { environmentChain, environmentName } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { oxideConstant } from '../lib/oxide_constants.js';
import { bucketPattern, parseMeasurements } from '../lib/release_schema.js';
import { type CatalogRef, fetchCatalogJson, readCatalogPointer } from '../lib/s3_catalog_store.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import {
  bridgeFactorySeedFile,
  bridgeFactorySeedSha256,
  parseBridgeFactorySeedDocument,
} from './parse_bridge_factory_seed.js';

export type HostMeasurement = { ref: CatalogRef; pcr0: string; pcr0Hash: string };

// keccak256 of the PCR0 bytes, as TeeRegistry.PCR0_HASH holds it.
export function pcr0Hash(pcr0: string): string {
  stringField(pcr0, 'PCR0', hex96);
  requireValue(!/^0+$/.test(pcr0), 'PCR0 is all zeros, the value of an enclave in debug mode');
  return keccak256(`0x${pcr0.toLowerCase()}`);
}

// The current revision of host release `id` and the PCR0 it measures. A bridge factory pins the revision by
// reference and the measurement by value: the host release is an artifact, not a unit.
export function hostMeasurement(bucket: string, environment: string, id: string): HostMeasurement {
  const pointer = readCatalogPointer(bucket, environment, `deployments/host/${id}/current.json`, `deployments/host/${id}/`);
  requireValue(pointer, `host release ${id} is not published in ${environment}`);
  const host = record(fetchCatalogJson(bucket, pointer.ref), 'host release');
  requireValue(host.environment === environment, 'host release belongs to another environment');
  requireValue(host.hostReleaseId === id, `host release pointer of ${id} names another release`);
  const pcr0 = parseMeasurements(host.measurements).PCR0.toLowerCase();
  return { ref: pointer.ref, pcr0, pcr0Hash: pcr0Hash(pcr0) };
}

// prepare_bridge_factory_inputs BRIDGE_FACTORY_ID ENVIRONMENT OUTPUT_FILE RELEASES_BUCKET: writes the Etherplan
// variables of one bridge factory and prints its deploy inputs. The inputs are the environment's L1 and Registry
// from environments/profiles/<environment>.json, the factory's seed, the rollup the Registry knows for the seed's
// rollup version, and the PCR0 of the seed's host release.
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
  const destination = path.resolve(outputFile);
  requireValue(
    destination.startsWith(`${root}${path.sep}`),
    'Generated bridge factory variables must be inside the repository',
  );
  requireValue(
    run('git', ['check-ignore', '-q', '--', destination], { allowFailure: true }).status === 0,
    'Generated bridge factory variables must be in a gitignored directory',
  );

  const id = parseUnitId('bridgeFactory', idArg);
  const mixer = etherplanMixer(environment, 'bridgeFactory', id);
  const document = parseBridgeFactorySeedDocument(
    parseJson(readFileSync(bridgeFactorySeedFile(environment, id)), 'bridge factory seed'),
  );
  const seed = document.deployment;
  const chain = environmentChain(environment);
  const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
  const owner = stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
  const host = hostMeasurement(bucket, environment, seed.hostRelease);
  const l2Recipient = `0x${oxideConstant('TEE_REGISTRY_L2_RECIPIENT').toString(16).padStart(64, '0')}`;

  const fields: [string, unknown][] = [
    ['mixer', mixer],
    ['chainId', chain.chainId],
    ['registryAddress', chain.registryAddress],
    ['registryCodeHash', chain.registryCodeHash],
    ['owner', owner],
    ['rollupVersion', seed.rollupVersion],
    ['rollup', l2.rollup],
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
