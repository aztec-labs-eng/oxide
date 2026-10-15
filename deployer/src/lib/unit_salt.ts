import { Fr } from '@aztec-labs/aztec.js/fields';

import { createHash } from 'node:crypto';

import { type UnitKind, unitScope } from './unit_id.js';

export type SaltPurpose = 'l2-token' | 'claim-fpc' | 'broadcaster';

// A stable public Aztec salt for one purpose of one unit in one environment, reduced into the field.
export function unitSalt(purpose: SaltPurpose, environment: string, kind: UnitKind, id: string): string {
  const digest = createHash('sha256')
    .update(`oxide:${purpose}:salt:v2:${unitScope(environment, kind, id)}`, 'utf8')
    .digest();
  return Fr.fromBufferReduce(digest).toString();
}
