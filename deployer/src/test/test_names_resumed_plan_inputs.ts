import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { namesResumedPlanInputs } from '../names/common.js';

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
