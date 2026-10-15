import { address, bytes32, record, requireValue, stringField } from '../lib/commands.js';
import { environmentChain, requireL1Chain } from '../lib/environment.js';
import { parseCatalogRef } from '../lib/s3_catalog_store.js';
import { type UnitRecord, type UnitSpec } from '../lib/unit_record.js';

type Json = Record<string, unknown>;
export type ChannelBody = Json & {
  rollupVersion: string;
  rollup: string;
  executor: Json & { address: string; codeHash: string };
  broadcaster: Json & { address: string; classId: string };
};
export type ChannelReceipt = UnitRecord<ChannelBody>;

// A channel serves one L2, not a bridge: neither contract knows about one, so every bridge on that L2 can use the
// same pair. Its anchor is the two contracts and the L2; the Broadcaster's address does not depend on the rollup, so
// the L2 must be part of the anchor for a channel ID to stay on one.
export const channelUnit: UnitSpec<ChannelBody> = {
  kind: 'channel',
  stages: ['verified'],
  anchoredBy: [],
  fixed: body => ({
    rollupVersion: body.rollupVersion,
    rollup: body.rollup,
    executor: { address: body.executor.address, codeHash: body.executor.codeHash },
    broadcaster: { address: body.broadcaster.address, classId: body.broadcaster.classId },
  }),
  // A rerun that reuses both contracts publishes nothing.
  facts: body => channelUnit.fixed(body),
  parseBody: (r, { environment }) => {
    requireL1Chain(environmentChain(environment), r, 'channel is on another chain');
    const executor = record(r.executor, 'executor');
    const broadcaster = record(r.broadcaster, 'broadcaster');
    requireValue(broadcaster.verifiedAt === 'checkpointed', 'Broadcaster is not checkpointed');
    parseCatalogRef(broadcaster.artifact, environment, 'artifacts/contracts/l2-broadcaster/');
    return {
      ...r,
      rollupVersion: stringField(r.rollupVersion, 'channel rollup version', /^(0|[1-9][0-9]*)$/),
      rollup: stringField(r.rollup, 'channel rollup', address),
      executor: {
        ...executor,
        address: stringField(executor.address, 'executor address', address),
        codeHash: stringField(executor.codeHash, 'executor code hash', bytes32),
      },
      broadcaster: {
        ...broadcaster,
        address: stringField(broadcaster.address, 'Broadcaster address', bytes32),
        classId: stringField(broadcaster.classId, 'Broadcaster class ID', bytes32),
      },
    };
  },
};
