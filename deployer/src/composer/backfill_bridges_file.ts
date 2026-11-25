import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { output, record, requireValue, stringField } from '../lib/commands.js';
import { type ChainIdentity, deployEnvironment } from '../lib/environment.js';
import { l1Rpc } from '../lib/l2.js';
import { upgradeEntry } from './compose_deployment.js';
import {
  type PublicRelease,
  type PublicReleases,
  bridgeView,
  insertAfter,
  publicReleasePrefix,
  readPublic,
  upsertBridgeView,
  writePublic,
} from './publish_deployment_manifest.js';

type Json = Record<string, unknown>;

// The chain reads that fill a value that a published release lacks.
export type ChainReader = { codeHash(address: string): string; owner(contract: string): string };

const address = /^0x[0-9a-fA-F]{40}$/;
const emptyCodeHash = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

// The bridge view of every deployment in an app release list. A release that the publisher wrote before the bridges
// file existed lacks the Portal owner and the two code hashes, so the backfill reads them from the chain. A
// backfilled earlier release puts the fields that its bridges share on the deployment, so each bridge reads as the
// deployment's fields with its own fields over them.
export function backfillBridgeViews(apps: unknown, read: ChainReader): PublicRelease[] {
  const document = Array.isArray(apps) ? { deployments: apps } : record(apps, 'app releases');
  requireValue(Array.isArray(document.deployments), 'app releases.deployments must be an array');
  return document.deployments.map((item, index) => {
    let view = bridgeView(
      upgradeEntry(record(item, `app releases.deployments[${index}]`)) as unknown as PublicRelease,
    ) as unknown as Json;
    if (typeof view.portalFactory === 'string' && view.portalOwner === undefined) {
      view = insertAfter(view, 'portalFactory', 'portalOwner', read.owner(view.portalFactory));
    }
    const bridges = (view.bridges as Json[]).map(bridge => {
      const fields = { ...view, ...bridge };
      let filled = bridge;
      if (typeof fields.portalFactory === 'string' && fields.portalOwner === undefined) {
        filled = insertAfter(filled, 'portalFactory', 'portalOwner', read.owner(fields.portalFactory));
      }
      if (typeof fields.underlying === 'string' && fields.underlyingCodeHash === undefined) {
        filled = insertAfter(filled, 'underlying', 'underlyingCodeHash', read.codeHash(fields.underlying));
      }
      if (typeof fields.portal === 'string' && fields.portalCodeHash === undefined) {
        filled = insertAfter(filled, 'portal', 'portalCodeHash', read.codeHash(fields.portal));
      }
      return filled;
    });
    return { ...view, bridges } as unknown as PublicRelease;
  });
}

// Reads the environment's L1 through `cast`. It fails unless the RPC serves that chain, so a wrong RPC cannot fill a
// release with another chain's values.
export function castReader(rpc: string, chain: ChainIdentity): ChainReader {
  requireValue(
    output('cast', ['chain-id', '--rpc-url', rpc]) === String(chain.chainId) &&
      output('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).toLowerCase() ===
        chain.genesisHash.toLowerCase(),
    'L1 network differs from the environment chain',
  );
  return {
    codeHash: at => {
      const hash = output('cast', ['codehash', stringField(at, 'address', address), '--rpc-url', rpc]).toLowerCase();
      requireValue(hash !== emptyCodeHash, `${at} has no code`);
      return hash;
    },
    owner: contract =>
      stringField(
        output('cast', ['call', stringField(contract, 'contract', address), 'owner()(address)', '--rpc-url', rpc]),
        `owner of ${contract}`,
        address,
      ),
  };
}

// backfill_bridges_file MAJOR_VERSION BUCKET ENVIRONMENT [--write]: writes the bridge view of every app deployment that
// apps/releases.json lists, and the view of the deployment in apps/current.json, to the bridges files. It reads the
// app files and the chain, and deploys nothing. The publisher keeps the bridges files in step after that.
export async function backfillBridgesFile(args: string[]): Promise<void> {
  const write = args.includes('--write');
  const [majorVersion, bucket, environment, ...extra] = args.filter(arg => arg !== '--write');
  requireValue(
    majorVersion && bucket && environment && extra.length === 0,
    'usage: backfill_bridges_file MAJOR_VERSION BUCKET ENVIRONMENT [--write]',
  );
  const site = deployEnvironment();
  requireValue(environment === site.name, 'release environment differs from TARGET_ENVIRONMENT');
  const apps = publicReleasePrefix(majorVersion, environment, 'oxide-app');
  const bridges = publicReleasePrefix(majorVersion, environment, 'oxide-bridge');
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-bridges-backfill-'));
  try {
    const file = (name: string) => path.join(temporary, name);
    const appReleases = readPublic(bucket, `${apps}/releases.json`, site.region, file('apps'));
    requireValue(appReleases, `${apps}/releases.json does not exist`);
    const appCurrent = readPublic(bucket, `${apps}/current.json`, site.region, file('apps-current'));
    const views = backfillBridgeViews(appReleases.value, castReader(l1Rpc(), site.chain));
    const releasesKey = `${bridges}/releases.json`;
    const currentKey = `${bridges}/current.json`;
    const beforeReleases = readPublic(bucket, releasesKey, site.region, file('bridges'));
    const beforeCurrent = readPublic(bucket, currentKey, site.region, file('bridges-current'));
    const releases: PublicReleases = views.reduce<PublicReleases>(
      (document, view) => upsertBridgeView(document, view).releases,
      (beforeReleases?.value as PublicReleases | undefined) ?? { schemaVersion: '5', deployments: [] },
    );
    const currentId = appCurrent
      ? stringField(record(appCurrent.value, 'apps current').deploymentId, 'current deployment ID')
      : undefined;
    const current = currentId ? releases.deployments.find(item => item.deploymentId === currentId) : undefined;
    requireValue(!currentId || current, `${currentId} is in apps/current.json but not in apps/releases.json`);
    const changes = [
      { key: releasesKey, before: beforeReleases, value: releases as unknown },
      ...(current ? [{ key: currentKey, before: beforeCurrent, value: current as unknown }] : []),
    ].filter(change => JSON.stringify(change.before?.value) !== JSON.stringify(change.value));
    console.log(JSON.stringify(releases, null, 2));
    for (const { key, before, value } of changes) {
      const url = `https://${site.domain}/${key.slice('manifest/'.length)}`;
      if (!write) {
        console.log(`Would publish ${url}; run again with --write to publish it.`);
        continue;
      }
      writePublic(bucket, key, site.region, value, before, file(`${path.basename(key)}-next`));
      requireValue(
        JSON.stringify(readPublic(bucket, key, site.region, file(`${path.basename(key)}-check`))?.value) ===
          JSON.stringify(value),
        `public ${key} readback differs`,
      );
      console.log(`Published: ${url}`);
    }
    if (changes.length === 0) console.log(`Unchanged: https://${site.domain}/${releasesKey.slice('manifest/'.length)}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
