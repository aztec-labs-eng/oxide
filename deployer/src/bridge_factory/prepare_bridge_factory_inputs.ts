import { readFileSync } from 'node:fs';

import { address, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { type ChainIdentity, environmentChain, environmentName } from '../lib/environment.js';
import { type RegistryL2, registryL2 } from '../lib/l2.js';
import { oxideConstant } from '../lib/oxide_constants.js';
import { bucketPattern, parseMeasurements, pcr0Hash } from '../lib/release_schema.js';
import { type CatalogRef, catalogPath, fetchCatalogJson, parseCatalogRef } from '../lib/s3_catalog_store.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import {
  type BridgeFactorySeed,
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

// The root variables of one bridge factory and of the environment: the chain and its Aztec Registry, the L2 of the
// factory, the Portal owner, and the inputs of the bridge-factory module.
export function bridgeFactoryVariables(input: {
  environment: string;
  id: string;
  seed: BridgeFactorySeed;
  chain: ChainIdentity;
  l2: RegistryL2;
  owner: string;
  pcr0Hash: string;
}) {
  const tee = input.seed.teeAttestation;
  return {
    chainId: input.chain.chainId,
    registryAddress: input.chain.registryAddress,
    registryCodeHash: input.chain.registryCodeHash,
    portalOwner: input.owner,
    ...input.l2,
    bridgeFactory: {
      mixer: etherplanMixer(input.environment, 'bridgeFactory', input.id),
      pcr0Hash: input.pcr0Hash,
      teeRegistryL2Recipient: `0x${oxideConstant('TEE_REGISTRY_L2_RECIPIENT').toString(16).padStart(64, '0')}`,
      teeAttestation: tee
        ? {
            certManagerAddress: tee.certManager.address,
            certManagerCodeHash: tee.certManager.codeHash,
            nitroValidatorAddress: tee.nitroValidator.address,
            nitroValidatorCodeHash: tee.nitroValidator.codeHash,
          }
        : null,
    },
  };
}

// The root values and evidence for one bridge factory. The caller writes the files.
export function bridgeFactoryInputs(idArg: string, environment: string, bucket: string) {
  requireValue(environmentName.test(environment), 'Invalid environment');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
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

  return {
    variables: bridgeFactoryVariables({ environment, id, seed, chain, l2, owner, pcr0Hash: host.pcr0Hash }),
    evidence: {
      environment,
      bridgeFactoryId: id,
      mixer,
      workspace: `${environment}__${id}`,
      owner,
      genesisHash: chain.genesisHash,
      rollupVersion: seed.rollupVersion,
      rollup: l2.rollup,
      seedSha256: bridgeFactorySeedSha256(document),
      hostRelease: host.ref,
      pcr0: host.pcr0,
      pcr0Hash: host.pcr0Hash,
    },
  };
}
