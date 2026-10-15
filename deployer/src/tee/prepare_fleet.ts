import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { aztecNodeUrlParameter } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { type CatalogRef, catalogPrefix, sha256 } from '../lib/s3_catalog_store.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import {
  currentBridgeFactoryRef,
  fleetId,
  fleetUnit,
  resolveAmi,
  selected,
  serviceVersion,
  validateSelection,
} from './fleet_record.js';
import { registrarFunding } from './registrar_funding.js';

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function prepareFleet(args: string[]): void {
  const [stage, idArg, output, bucket, countArg = '0', ...extra] = args;
  requireValue(
    stage &&
      idArg &&
      output &&
      bucket &&
      extra.length === 0 &&
      ['platform', 'services', 'releases'].includes(stage) &&
      ['0', '1'].includes(countArg),
    'usage: prepare_fleet platform|services|releases FLEET_ID OUT_DIR BUCKET [REGISTRAR_COUNT]',
  );
  const id = fleetId(idArg);
  const { name: environment, region, accountId, hostedZoneId, domain, teeFleet, chain } = deployEnvironment();
  const store = s3Store(bucket, environment);
  const current = readCurrent(store, fleetUnit, id);
  // A rollout may name the bridge factory by ID; it then runs on the factory's current revision.
  const factoryId = process.env.TEE_BRIDGE_FACTORY_ID;
  if (factoryId && !process.env.TEE_BRIDGE_FACTORY_REFERENCE) {
    process.env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(currentBridgeFactoryRef(store, factoryId));
  }
  const selection = selected(environment, id, current);
  const records = validateSelection(store, bucket, selection, current);
  // Root outputs the TEE roots consume; the workflow loads them from SSM.
  const stateBucket = () => stringField(process.env.TEE_STATE_BUCKET, 'TEE_STATE_BUCKET', bucketPattern);
  const kmsKeyArn = () => stringField(process.env.RELEASES_KMS_KEY_ARN, 'RELEASES_KMS_KEY_ARN', /^arn:aws:kms:/);
  mkdirSync(output, { recursive: true });
  if (stage === 'releases' && process.env.TEE_OUTPUTS_ONLY !== '1') selection.amiId = resolveAmi(selection);
  writeJson(path.join(output, 'selection.json'), selection);
  writeJson(path.join(output, 'changes.json'), selection.changes);
  const name = stage === 'services' ? `services-${countArg}` : stage;
  // Every TEE root takes these; the provider refuses any other account.
  const common = { fleet_id: id, environment, aws_region: region, expected_account_id: accountId };
  let vars: Record<string, unknown>;
  if (stage === 'platform') {
    vars = common;
  } else if (stage === 'services') {
    // Every host pool registers its enclaves on the fleet's one TeeRegistry: its bridge factory's.
    const releases = [{ id: records.host.hostReleaseId, host_release: selection.host }];
    if (selection.previousHost && records.previousHost && process.env.TEE_RETAIN_PREVIOUS_HOST !== '0') {
      releases.push({ id: selection.previousHost.id, host_release: selection.previousHost.ref });
    }
    const { registrar } = records;
    vars = {
      ...common,
      catalog_bucket: bucket,
      catalog_prefix: catalogPrefix(environment),
      // The registrar waits for registration messages on the L2 of the fleet's TeeRegistry.
      aztec_node_url_parameter: aztecNodeUrlParameter(environment, registrar.rollupVersion),
      bridge_factory: selection.bridgeFactory,
      tee_registry: {
        address: registrar.address,
        deployment_block: registrar.deploymentBlock,
        code_hash: registrar.codeHash,
        l1_chain_id: registrar.l1ChainId,
        rollup_version: registrar.rollupVersion,
      },
      platform_state_bucket: stateBucket(),
      public_zone_id: hostedZoneId,
      domain,
      alarm_topic_arn: stringField(process.env.ALERTS_TOPIC_ARN, 'ALERTS_TOPIC_ARN', /^arn:aws:sns:/),
      release_artifact_kms_key_arns: [kmsKeyArn()],
      registrar_image: records.services.registrar.image,
      router_image: records.services.router.image,
      registrar_version: serviceVersion(records.services.registrar),
      router_version: serviceVersion(records.services.router),
      registrar_desired_count: Number(countArg),
      // The alarm fires below the balance that a provision tops the key up from.
      registrar_eth_low_threshold: Number(registrarFunding(chain.chainId).l1.minimumWei) / 1e18,
      releases,
    };
  } else {
    const hosts: Record<string, { ref: CatalogRef; ami_id: string | null }> = {
      [records.host.hostReleaseId]: { ref: selection.host, ami_id: selection.amiId },
    };
    if (selection.previousHost && process.env.TEE_RETAIN_PREVIOUS_HOST !== '0') {
      hosts[selection.previousHost.id] = {
        ref: selection.previousHost.ref,
        ami_id: selection.previousHost.amiId,
      };
    }
    vars = {
      ...common,
      catalog_bucket: bucket,
      catalog_prefix: catalogPrefix(environment),
      platform_state_bucket: stateBucket(),
      artifact_kms_key_arn: kmsKeyArn(),
      host_id: records.host.hostReleaseId,
      hosts,
      // The profile's host shape. JSON drops an undefined field, so one the profile omits keeps the root's default.
      instance_type: teeFleet.instanceType,
      desired_capacity: teeFleet.hosts,
      max_size: teeFleet.maxHosts,
      enclave_cpu_count: teeFleet.enclaveCpuCount,
      enclave_memory_mib: teeFleet.enclaveMemoryMiB,
    };
  }
  writeJson(path.join(output, `${name}.tfvars.json`), vars);
  writeFileSync(path.join(output, `${name}.identity`), `${id}\n${sha256(Buffer.from(JSON.stringify(selection)))}\n`);
}
