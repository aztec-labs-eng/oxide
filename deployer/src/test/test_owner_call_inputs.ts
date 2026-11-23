import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planForwardingRows } from '../forwarding_table/forwarding_table.js';

const token = `0x${'1'.repeat(40)}`;
const portal = `0x${'2'.repeat(40)}`;
const zero = `0x${'0'.repeat(40)}`;
const deposit = { beneficiaryFee: '10', sweepTip: '2' };
const registration = { beneficiaryFee: '0', sweepTip: '3' };

test('forwarding owner calls distinguish new rows, appended intents and unchanged rows', () => {
  const rows = { dai: { token, portal, intents: { deposit, registration } } };
  const fresh = planForwardingRows(rows, {}).dai!;
  assert.equal(fresh.create, true);
  assert.equal(fresh.write, true);
  assert.deepEqual(fresh.before, [zero, ['0', '0', '0'], ['0', '0', '0']]);
  assert.deepEqual(fresh.intents, [
    [1, '10', '2'],
    [2, '0', '3'],
  ]);
  assert.deepEqual(fresh.intentNumbers, [1, 2, 4]);
  const appended = planForwardingRows(rows, { dai: { portal, intents: { deposit } } }).dai!;
  assert.equal(appended.create, false);
  assert.deepEqual(appended.intents, [[2, '0', '3']]);
  assert.deepEqual(appended.before, [portal, ['10', '0', '0'], ['2', '0', '0']]);
  assert.equal(planForwardingRows(rows, rows).dai!.write, false);
});

test('forwarding owner calls preserve append-only rows, fees and Portal identity', () => {
  const current = { dai: { token, portal, intents: { deposit } } };
  assert.throws(() => planForwardingRows({}, current), /drops rows/);
  assert.throws(
    () => planForwardingRows({ dai: { token, portal: zero, intents: { deposit } } }, current),
    /moves from Portal/,
  );
  assert.throws(
    () => planForwardingRows({ dai: { token, portal, intents: { deposit: registration } } }, current),
    /changes or drops intent/,
  );
});
