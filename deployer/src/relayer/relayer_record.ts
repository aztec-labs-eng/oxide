import path from 'node:path';

import { address, record, requireValue } from '../lib/commands.js';
import { rollupVersionPattern } from '../lib/environment.js';
import {
  type Current, type Store, type UnitRecord, type UnitSpec,
  parseRevisionRef, publishRevision, readCurrent, requireAnchor,
} from '../lib/unit_record.js';
import { type Context, type Json, field, save } from './common.js';
import { addressList } from './selection.js';

export type RelayerReceipt = UnitRecord<Json>;

export const relayerUnit: UnitSpec<Json> = {
  kind: 'relayer',
  stages: ['verified'],
  anchoredBy: [],
  fixed: body => ({ l1ChainId: body.l1ChainId, rollupVersion: body.rollupVersion }),
  facts: ({ sourceCommit: _commit, checkedAt: _checked, readiness: _readiness, ...facts }) => facts,
  parseBody: (body, { id, environment, requires }) => {
    requireValue(Object.keys(requires).length === 0, 'relayer has dependencies');
    requireValue(Number.isSafeInteger(body.l1ChainId), 'relayer L1 chain ID is invalid');
    field(body.majorVersion, 'major version', /^(0|[1-9][0-9]*)$/);
    field(body.manifestUrl, 'manifest URL');
    field(body.portal, 'Portal', address);
    field(body.rollupVersion, 'rollup version', rollupVersionPattern);
    const policy = record(body.policy, 'relayer policy');
    addressList(policy.payoutTokens, 'payout tokens');
    addressList(policy.excludePortals, 'exclude Portals');
    record(body.image, 'relayer image');
    record(body.foundation, 'relayer foundation outputs');
    record(body.runtime, 'relayer runtime outputs');
    field(body.signerAddress, 'relayer signer address', address);
    const readiness = record(body.readiness, 'relayer readiness');
    if (body.deployed === undefined) {
      requireValue(readiness.ready === true, 'verified relayer has not passed its readiness check');
    } else {
      // Legacy verified receipts named their deployed precursor and called readiness "submission".
      // Accept them as the current anchor so the next deploy can replace them with the single-stage format.
      requireValue(parseRevisionRef(body.deployed, environment, 'relayer', 'deployed relayer').id === id,
        "verified relayer names another relayer's deployment");
      requireValue(readiness.submission === true, 'legacy verified relayer did not pass its submission check');
    }
    requireValue(Array.isArray(body.servedPortals), 'verified relayer has no served Portals');
    for (const portal of body.servedPortals) field(portal, 'served Portal', address);
    return body;
  },
};

export function readRelayerCurrent(store: Store, id: string): Current<Json> | undefined {
  return readCurrent(store, relayerUnit, id);
}

export function requireRelayerAnchor(current: Current<Json> | undefined, chainId: number, rollupVersion: string): void {
  requireAnchor(relayerUnit, current, { l1ChainId: chainId, rollupVersion }, {});
}

export function publishRelayerReceipt(ctx: Context, store: Store, receipt: Json & { stage: string; requires: {} }, previous: Current<Json> | undefined): void {
  const { ref, record: published } = publishRevision(store, relayerUnit, ctx.config.relayer_id, receipt, {
    expected: previous?.ref ?? null,
  });
  save(path.join(ctx.out, 'relayer-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}
