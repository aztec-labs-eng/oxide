import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { type JournalEntry, selectUnfinishedPlan, unfinishedPlanHashes } from '../etherplan/unfinished_plan.js';
import { namesResumedPlanInputs } from '../names/common.js';

const planA = `0x${'a'.repeat(64)}`;
const planB = `0x${'b'.repeat(64)}`;

// The records of one action, in journal order.
function action(planHash: string, actionId: string, start: number, ...phases: (string | Partial<JournalEntry>)[]) {
  return phases.map((phase, index): JournalEntry => ({
    planHash,
    actionId,
    sequence: start + index,
    ...(typeof phase === 'string' ? { phase } : (phase as { phase: string })),
  }));
}

const finished = ['intent', 'signed', 'broadcast-attempt', 'broadcast', 'receipt', 'verified'];

test('a journal whose transactions are all verified has no unfinished plan', () => {
  assert.deepEqual(unfinishedPlanHashes([]), []);
  assert.deepEqual(
    unfinishedPlanHashes([
      ...action(planA, 'contract:a', 1, ...finished),
      ...action(planA, 'contract:b', 7, ...finished),
    ]),
    [],
  );
});

test('a plan is unfinished while the latest record of a signed transaction is in a live phase', () => {
  for (const last of ['signed', 'broadcast-attempt', 'broadcast', 'receipt']) {
    const phases = finished.slice(0, finished.indexOf(last) + 1);
    assert.deepEqual(
      unfinishedPlanHashes([
        ...action(planA, 'contract:a', 1, ...finished),
        ...action(planB, 'contract:b', 7, ...phases),
      ]),
      [planB],
      last,
    );
  }
});

test('an action that stopped before its signature is not unfinished', () => {
  assert.deepEqual(unfinishedPlanHashes(action(planA, 'contract:a', 1, 'intent')), []);
  assert.deepEqual(
    unfinishedPlanHashes(action(planA, 'contract:a', 1, 'intent', { phase: 'failed', code: 'nonce-race' })),
    [],
  );
});

test('a nonce-race failure and a replacement intent keep the plan unfinished; another failure does not', () => {
  const sent = ['intent', 'signed', 'broadcast-attempt'];
  assert.deepEqual(
    unfinishedPlanHashes(action(planA, 'contract:a', 1, ...sent, { phase: 'failed', code: 'nonce-race' })),
    [planA],
  );
  assert.deepEqual(
    unfinishedPlanHashes(action(planA, 'contract:a', 1, ...sent, { phase: 'intent', replacement: true })),
    [planA],
  );
  assert.deepEqual(
    unfinishedPlanHashes(action(planA, 'contract:a', 1, ...sent, { phase: 'failed', code: 'reverted' })),
    [],
  );
});

test('the records of parallel actions interleave, and the journal order does not matter', () => {
  const a = action(planA, 'contract:a', 1, 'intent', 'signed');
  const b = action(planA, 'contract:b', 3, ...finished);
  const tail = action(planA, 'contract:a', 9, 'broadcast-attempt', 'broadcast', 'receipt', 'verified');
  assert.deepEqual(unfinishedPlanHashes([...b, ...a]), [planA]);
  assert.deepEqual(unfinishedPlanHashes([...tail, ...b, ...a]), []);
});

test('the same action ID in two plans is two actions', () => {
  assert.deepEqual(
    unfinishedPlanHashes([
      ...action(planA, 'contract:a', 1, 'intent', 'signed', 'broadcast'),
      ...action(planB, 'contract:a', 4, ...finished),
    ]),
    [planA],
  );
});

test('the unfinished plan is selected only when it is the one unfinished plan and inside the spend cap', () => {
  const plan = { planHash: planA, maxSpendWei: '100' };
  const plans = new Map([[planA, plan]]);
  assert.equal(selectUnfinishedPlan([], plans, '100'), null);
  assert.equal(selectUnfinishedPlan([planA], plans, '100'), plan);
  assert.equal(selectUnfinishedPlan([planA], plans, '101'), plan);
  assert.equal(selectUnfinishedPlan([planA], plans, undefined), plan);
  assert.throws(() => selectUnfinishedPlan([planA], plans, '99'), /more than ETHERPLAN_MAX_SPEND_WEI/);
  assert.throws(() => selectUnfinishedPlan([planA], plans, '1e3'), /unsigned integer/);
  assert.throws(() => selectUnfinishedPlan([planA, planB], plans, '100'), /each have an unfinished transaction/);
  assert.throws(() => selectUnfinishedPlan([planB], plans, '100'), /no saved plan/);
  assert.throws(() => selectUnfinishedPlan([planA], new Map([[planA, { planHash: planA }]]), '100'), /no spend cap/);
});

test('the inputs of a resumed names plan are the values that its repoint calls expect before the call', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'resumed-plan-'));
  const plan = path.join(dir, 'plan.json');
  const out = path.join(dir, 'previous.ethpvars');
  const resolver = '0x739912363dfafc6038a8fa70142ac10307c6f7c4';
  const zero = '0x0000000000000000000000000000000000000000';
  writeFileSync(
    plan,
    JSON.stringify({
      resources: [
        { id: 'contract:resolver', kind: 'contract', action: 'deploy' },
        // The interrupted apply sent this call, and a new plan would not show its earlier value.
        { id: 'call:setResolver', kind: 'call', action: 'call', before: { expected: resolver } },
        { id: 'call:setRegistrationController', kind: 'call', action: 'reuse', before: { expected: zero } },
        { id: 'call:setDepositConfig_dai', kind: 'call', action: 'call', before: { expected: ['1', '200', '2'] } },
        { id: 'call:blessTable', kind: 'call', action: 'call', before: { expected: false } },
      ],
    }),
  );
  const log = console.log;
  console.log = () => {};
  try {
    namesResumedPlanInputs(['name-core', plan, out]);
    assert.deepEqual(JSON.parse(readFileSync(`${out}.json`, 'utf8')), {
      previousResolver: resolver,
      previousRegistrationController: zero,
      previousDepositConfig_dai: ['1', '200', '2'],
    });
    assert.equal(
      readFileSync(out, 'utf8'),
      `previousResolver = "${resolver}"\npreviousRegistrationController = "${zero}"\n` +
        'previousDepositConfig_dai = ["1","200","2"]\n',
    );
    writeFileSync(plan, JSON.stringify({ resources: [{ id: 'call:setResolver', kind: 'call', action: 'call' }] }));
    assert.throws(() => namesResumedPlanInputs(['name-core', plan, out]), /no value before the call/);
  } finally {
    console.log = log;
  }
});
