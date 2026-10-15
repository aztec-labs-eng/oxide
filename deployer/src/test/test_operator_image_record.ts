import assert from 'node:assert/strict';
import { test } from 'node:test';

import { operatorImageRecord } from '../resolver/operator.js';

const digest = `sha256:${'a'.repeat(64)}`;
const uri = `123456789012.dkr.ecr.eu-west-2.amazonaws.com/oxide-resolver-dev@${digest}`;
const pins = { circuit: 'pinned' };

test('a resolver image record is the same for the same bytes, whoever pushed them', () => {
  const first = operatorImageRecord('dev', 'rop-a', { image: uri, digest, configDigest: 'sha256:c', tag: 'abc-1-1', imageId: 'x', localId: 'l1', sourceCommit: 'a'.repeat(40) }, pins);
  const second = operatorImageRecord('dev', 'rop-a', { image: uri, digest, configDigest: 'sha256:c', tag: 'def-2-1', imageId: 'y', localId: 'l2', sourceCommit: 'b'.repeat(40) }, pins);
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first).sort(), ['environment', 'image', 'operatorId', 'proofSmoke', 'resolverPin']);
});

test('a resolver image record changes with the digest, the operator or the verifier pins', () => {
  const base = operatorImageRecord('dev', 'rop-a', { image: uri, digest }, pins);
  const other = `sha256:${'b'.repeat(64)}`;
  assert.notDeepEqual(operatorImageRecord('dev', 'rop-a', { image: uri.replace(digest, other), digest: other }, pins), base);
  assert.notDeepEqual(operatorImageRecord('dev', 'rop-b', { image: uri, digest }, pins), base);
  assert.notDeepEqual(operatorImageRecord('dev', 'rop-a', { image: uri, digest }, { circuit: 'other' }), base);
});

test('a resolver image record refuses an unpinned or malformed image', () => {
  assert.throws(() => operatorImageRecord('dev', 'rop-a', { image: uri.replace(`@${digest}`, ':latest'), digest }, pins), /not pinned/);
  assert.throws(() => operatorImageRecord('dev', 'rop-a', { image: uri, digest: 'sha256:short' }, pins), /digest/);
});
