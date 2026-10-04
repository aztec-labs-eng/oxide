import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { cleanCommit, hex40, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import {
  type BridgeContext,
  type Measurements,
  bucketPattern,
  parseBridgeContext,
  parseMeasurements,
} from '../lib/release_schema.js';
import {
  type CatalogRef,
  catalogPath,
  fileSha256,
  parseCatalogRef,
  publishCatalogJson,
} from '../lib/s3_catalog_store.js';
import {
  type Dependency,
  dependency,
  parseDependency,
  requireDependency,
  requireSatisfied,
  s3Store,
} from '../lib/unit_record.js';

export type HostRelease = {
  environment: string;
  hostReleaseId: string;
  // The host release is an artifact, not a unit, but it depends on a bridge: the Portal, token and chain built into
  // the enclave are the bridge's fixed values, so any revision of the bridge serves. `ref` is the revision it was
  // built with, whose L2 artifact the registrar hands its enclaves.
  requires: { bridge: Dependency };
  sourceCommit: string;
  builder: Record<string, unknown>;
  dockerImageId: string;
  eif: CatalogRef;
  measurements: Measurements;
  bridgeContext: BridgeContext;
  hostRuntimeBundle: CatalogRef;
  proxyBundle: CatalogRef;
};

export function parseHostRelease(value: unknown, environment: string): HostRelease {
  const r = record(value, 'host release');
  requireValue(r.environment === environment, 'host release belongs to another environment');
  const hostReleaseId = stringField(r.hostReleaseId, 'hostReleaseId', /^enc-[a-z0-9-]{1,27}$/);
  const requires = {
    bridge: parseDependency(record(r.requires, 'host release requires').bridge, environment, 'requires.bridge'),
  };
  requireDependency(requires, 'bridge', 'bridge', 'identity');
  const eif = parseCatalogRef(r.eif, environment, 'artifacts/host/eif/');
  const hostRuntimeBundle = parseCatalogRef(r.hostRuntimeBundle, environment, 'artifacts/host/runtime/');
  const proxyBundle = parseCatalogRef(r.proxyBundle, environment, 'artifacts/host/proxy/');
  requireValue(eif.path === catalogPath(environment, `artifacts/host/eif/${eif.sha256}/oxide.eif`), 'invalid EIF path');
  requireValue(
    hostRuntimeBundle.path ===
      catalogPath(environment, `artifacts/host/runtime/${hostRuntimeBundle.sha256}/host-runtime.tar.gz`),
    'invalid runtime path',
  );
  requireValue(
    proxyBundle.path === catalogPath(environment, `artifacts/host/proxy/${proxyBundle.sha256}/proxy.bundle`),
    'invalid proxy path',
  );
  return {
    environment,
    hostReleaseId,
    requires,
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    builder: record(r.builder, 'builder'),
    dockerImageId: stringField(r.dockerImageId, 'dockerImageId', /^sha256:[a-f0-9]{64}$/),
    eif,
    measurements: parseMeasurements(r.measurements),
    bridgeContext: parseBridgeContext(r.bridgeContext),
    hostRuntimeBundle,
    proxyBundle,
  };
}

// The host release was built for this bridge, of which `bridge`, the revision `bridgeRef` names, is one revision: the
// Portal, chain, token and rollup version built into the enclave are the bridge's fixed values. The release ID
// names the build, not a fleet: every fleet of the bridge may run it.
export function requireHostBridge(host: HostRelease, bridge: BridgeReceipt, bridgeRef: CatalogRef): void {
  requireSatisfied(host.requires.bridge, bridgeRef, bridge, 'host release was built for another bridge');
  requireValue(
    host.bridgeContext.PORTAL_ADDRESS.toLowerCase() === bridge.portal.toLowerCase(),
    'host Portal differs from bridge receipt',
  );
  requireValue(
    host.bridgeContext.L1_CHAIN_ID === String(bridge.l1ChainId),
    'host L1 chain differs from bridge receipt',
  );
  requireValue(
    host.bridgeContext.L2_TOKEN_ADDRESS.toLowerCase() === bridge.token.toLowerCase(),
    'host L2 token differs from bridge receipt',
  );
  requireValue(
    host.bridgeContext.ROLLUP_VERSION === String(bridge.rollupVersion),
    'host rollup version differs from bridge receipt',
  );
}

export function publishHostRelease(args: string[]): void {
  const [directory, bucket, ...extra] = args;
  requireValue(directory && bucket && extra.length === 0, 'usage: publish_host_release RELEASE_DIR BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const read = (name: string): unknown => parseJson(readFileSync(path.join(directory, name)), name);
  const environment = deployEnvironment().name;
  const bridgeRef = parseCatalogRef(read('bridge-ref.json'), environment, 'deployments/bridge/');
  const bridge = readBridge(s3Store(bucket, environment), bridgeRef);
  const eif = parseCatalogRef(read('eif-ref.json'), environment, 'artifacts/host/eif/');
  const bundles = record(read('bundle-receipt.json'), 'host bundle receipt');
  const sourceCommit = cleanCommit();
  requireValue(
    readFileSync(path.join(directory, '../enclave-release/first/source.commit'), 'utf8').trim() === sourceCommit,
    'EIF source differs from checkout',
  );
  requireValue(bundles.sourceCommit === sourceCommit, 'bundles source differs from checkout');
  const host: HostRelease = parseHostRelease(
    {
      environment,
      hostReleaseId: readFileSync(path.join(directory, 'enclave-id'), 'utf8').trim(),
      requires: { bridge: dependency('identity', bridgeRef, bridge) },
      sourceCommit,
      builder: read('../enclave-release/first/builder.json'),
      dockerImageId: readFileSync(path.join(directory, '../enclave-release/first/image.id'), 'utf8').trim(),
      eif,
      measurements: read('../enclave-release/first/measurements.json'),
      bridgeContext: read('../enclave-release/first/context.json'),
      hostRuntimeBundle: bundles.hostRuntimeBundle,
      proxyBundle: bundles.proxyBundle,
    },
    environment,
  );
  requireHostBridge(host, bridge, bridgeRef);
  const built = path.join(directory, '../enclave-release/first/oxide.eif');
  requireValue(fileSha256(built) === host.eif.sha256, 'EIF reference differs from built bytes');
  requireValue(
    fileSha256(path.join(directory, 'host-runtime.tar.gz')) === host.hostRuntimeBundle.sha256,
    'host runtime reference differs from built bytes',
  );
  requireValue(
    fileSha256(path.join(directory, 'proxy.bundle')) === host.proxyBundle.sha256,
    'proxy reference differs from built bytes',
  );
  const output = path.join(directory, 'host-release.json');
  const bytes = Buffer.from(`${JSON.stringify(host, null, 2)}\n`);
  if (existsSync(output)) {
    requireValue(readFileSync(output).equals(bytes), 'existing host release candidate differs from inputs');
  } else {
    writeFileSync(output, bytes, { flag: 'wx' });
  }
  const ref = publishCatalogJson(bucket, environment, `deployments/host/${host.hostReleaseId}`, host);
  console.log(JSON.stringify(ref, null, 2));
}
