import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import { address, record, requireValue } from '../lib/commands.js';
import { requireSameL2 } from '../lib/environment.js';
import {
  type Current,
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireAnchor,
  requireDependency,
  requireSatisfied,
  s3Store,
} from '../lib/unit_record.js';
import { type FleetReceipt, fleetUnit } from '../tee/fleet_record.js';
import { parseHostRelease, requireHostBridge } from '../tee/host_release.js';
import { type Context, type Json, type Receipts, field, save } from './common.js';

// The receipt references a relayer record names in its dependencies.
export function recordedReceipts(relayer: RelayerReceipt): Receipts {
  return {
    bridge: relayer.requires.bridge!.ref,
    channel: relayer.requires.channel!.ref,
    fleet: relayer.requires.fleet!.ref,
  };
}

export type RelayerReceipt = UnitRecord<Json>;

// A relayer runs on its bridge's current bridge revision, takes its enclave URL from a fleet, and watches one
// channel's Broadcaster. Its L2 cursor follows that Broadcaster, so the channel is part of its anchor. The bridge is
// not: its state is kept per Portal, so moving to a new bridge is a new revision of the same relayer.
export const relayerUnit: UnitSpec<Json> = {
  kind: 'relayer',
  stages: ['deployed', 'verified'],
  anchoredBy: ['channel'],
  fixed: () => ({}),
  facts: ({ sourceCommit: _commit, checkedAt: _checked, readiness: _readiness, ...facts }) => facts,
  parseBody: (r, { id, environment, stage, requires }) => {
    requireDependency(requires, 'bridge', 'bridge', 'exact');
    requireDependency(requires, 'fleet', 'fleet', 'identity');
    requireDependency(requires, 'channel', 'channel', 'identity');
    record(r.image, 'relayer image');
    record(r.foundation, 'relayer foundation outputs');
    record(r.runtime, 'relayer runtime outputs');
    if (stage === 'verified') {
      requireValue(
        parseRevisionRef(r.deployed, environment, 'relayer', 'deployed relayer').id === id,
        "verified relayer names another relayer's deployment",
      );
      field(r.signerAddress, 'relayer signer address', address);
      requireValue(
        record(r.readiness, 'relayer readiness').submission === true,
        'verified relayer has not passed its submission check',
      );
    }
    return r;
  },
};

type Resolved = { bridge: BridgeReceipt; channel: ChannelReceipt; fleet: FleetReceipt; requires: Requires };

// Fetches the three receipts by hash and requires that they describe one chain, bridge, and fleet. Each record's
// parser checks that it is on the environment's chain; a channel serves every bridge on that chain.
export function resolveReceipts(store: Store, refs: Receipts): Resolved {
  const bridge = readBridge(store, refs.bridge);
  const fleet = readRecord(store, fleetUnit, refs.fleet);
  // The fleet and its host depend on the bridge by identity; the relayer runs on the revision it was given.
  requireSatisfied(fleet.requires.bridge, refs.bridge, bridge, 'relayer fleet serves another bridge');
  const host = parseHostRelease(store.fetch(fleet.host), store.environment);
  requireHostBridge(host, bridge, refs.bridge);
  field(fleet.outputs.services.router_url, 'fleet router URL', /^https:\/\/[^/@]+$/);
  const channel = readRecord(store, channelUnit, refs.channel);
  requireSameL2(channel, bridge, 'relayer channel is on another L2 than its bridge');
  return {
    bridge,
    channel,
    fleet,
    requires: {
      bridge: dependency('exact', refs.bridge, bridge),
      fleet: dependency('identity', refs.fleet, fleet),
      channel: dependency('identity', refs.channel, channel),
    },
  };
}

export function readRelayerCurrent(store: Store, id: string): Current<Json> | undefined {
  return readCurrent(store, relayerUnit, id);
}

// A relayer ID stays on its channel; a new bridge, or a new revision of its bridge, redeploys it in place.
export function requireRelayerAnchor(current: Current<Json> | undefined, requires: Requires): void {
  requireAnchor(relayerUnit, current, {}, requires);
}

export function writeRelayerCurrentRefs(args: string[]): void {
  const [bucket, environment, id, out, ...extra] = args;
  requireValue(
    bucket && environment && id && out && extra.length === 0,
    'usage: relayer_current_refs BUCKET ENVIRONMENT RELAYER_ID OUT_DIR',
  );
  const current = readRelayerCurrent(s3Store(bucket, environment), id);
  requireValue(current, 'relayer has no current receipt');
  const refs = recordedReceipts(current.record);
  mkdirSync(path.resolve(out), { recursive: true, mode: 0o700 });
  for (const name of ['bridge', 'channel', 'fleet'] as const) {
    save(path.join(out, name + '-ref.json'), refs[name]);
  }
  save(path.join(out, 'current-ref.json'), current.ref);
}

export function publishRelayerReceipt(
  ctx: Context,
  store: Store,
  receipt: Json & { stage: string; requires: Requires },
  previous: Current<Json> | undefined,
): void {
  const { config, out } = ctx;
  const { ref, record: published } = publishRevision(store, relayerUnit, config.relayer_id, receipt, {
    expected: previous?.ref ?? null,
  });
  save(path.join(out, 'relayer-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}
