import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { root } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import {
  etherplanMixer,
  maxUnitIdLength,
  parseUnitId,
  unitIdPattern,
  unitKinds,
  unitPrefix,
  unitScope,
} from '../lib/unit_id.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

test('unit IDs use 1-4 freehand lowercase letters and vN without leading zeroes', () => {
  assert.equal(parseUnitId('bridge', 'brg-v8'), 'brg-v8');
  assert.equal(parseUnitId('channel', 'chn-v1'), 'chn-v1');
  for (const id of ['a-v1', 'ab-v2', 'sky-v3', 'abcd-v4', 'flt-v8']) {
    assert.equal(parseUnitId('bridge', id), id);
  }
  assert.equal(parseUnitId('entry', `dep-v${'1'.repeat(maxUnitIdLength - 5)}`).length, maxUnitIdLength);
  assert.equal(parseUnitId('fleet', `abcd-v${'1'.repeat(maxUnitIdLength - 6)}`).length, maxUnitIdLength);
  for (const bad of [
    'brg-',
    'brg-v',
    'brg-v0',
    'brg-v01',
    'brg-008',
    'brg-00a',
    'BRG-v8',
    'brg-v8 ',
    'brg-dev-v8',
    'brg_v8',
    'abcde-v1',
    'a1-v1',
    '-v1',
    `brg-v${'1'.repeat(maxUnitIdLength - 4)}`,
    `abcd-v${'1'.repeat(maxUnitIdLength - 5)}`,
    8,
    undefined,
  ]) {
    assert.throws(() => parseUnitId('bridge', bad), /bridge ID/, String(bad));
  }
  assert.throws(() => parseUnitId('fleet', 'abcde-v8', 'FLEET_ID'), /FLEET_ID must be 1-4 lowercase letters/);
});

test('the scope and the Etherplan mixer combine the environment and the ID', () => {
  assert.equal(unitScope('dev', 'fleet', 'flt-v8'), 'dev/flt-v8');
  assert.equal(unitScope('dev', 'fleet', 'sky-v8'), 'dev/sky-v8');
  assert.equal(etherplanMixer('dev', 'nameStack', 'ns-v8'), 'oxide/dev/ns-v8');
  assert.throws(() => etherplanMixer('Dev', 'nameStack', 'ns-v8'), /environment/);
  assert.throws(() => etherplanMixer('dev', 'nameStack', 'abcde-v8'), /nameStack ID/);
});

test('unit_id checks an ID and prints it or its mixer in the target environment', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, 'unit_id', ...args], {
      encoding: 'utf8',
      env: { ...process.env, TARGET_ENVIRONMENT: 'dev', AWS_REGION: '' },
    });
  assert.equal(run('bridge', 'brg-v8').stdout.trim(), 'brg-v8');
  assert.equal(run('bridge', 'sky-v8').stdout.trim(), 'sky-v8');
  assert.equal(run('channel', 'chn-v8', '--mixer').stdout.trim(), 'oxide/dev/chn-v8');
  assert.match(run('bridge', 'brg-dev-v8').stderr, /bridge ID must be 1-4 lowercase letters/);
  assert.match(run('seed', 'brg-v8').stderr, /unknown unit kind: seed/);
  assert.match(run('bridge').stderr, /usage: unit_id/);
});

// Terraform, shell, and the registrar cannot import unit_id.ts, so each carries a literal copy of
// the grammar it enforces. This test is what keeps those copies honest.
test('every literal copy of the ID and environment grammars matches the module', () => {
  const anyUnit = unitIdPattern.source;
  const bridgeSuffix = `${anyUnit.slice(1, -1)}/[a-f0-9]{64}`;
  const environment = environmentName.source;
  const copies: Record<string, { grammars: string[]; length?: boolean }> = {
    '.github/workflows/deploy-oxide.yml': { grammars: [anyUnit], length: true },
    'deployer/bash/etherplan/etherplan_workspace.sh': { grammars: [anyUnit, environment], length: true },
    'deployer/bash/lib/resolver_common.sh': { grammars: [anyUnit, environment], length: true },
    'deployer/bash/bridge/prepare_bridge_deployment.sh': { grammars: [environment] },
    'infra/tee/platform/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/tee/services/variables.tf': {
      grammars: [`"${anyUnit}"`, `"${environment}"`, 'deployments/bridge/', bridgeSuffix],
      length: true,
    },
    'infra/tee/releases/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/relayer/foundation/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/relayer/runtime/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/resolver/foundation/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/resolver/runtime/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'tee-host/bin/boot-tee': { grammars: [anyUnit], length: true },
    'yarn-project/tee-registrar/src/verification.ts': { grammars: ['deployments/bridge/', bridgeSuffix.replace('/', '\\/')] },
  };
  for (const [file, expected] of Object.entries(copies)) {
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const grammar of expected.grammars) assert.ok(text.includes(grammar), `${file} lacks ${grammar}`);
    if (expected.length) {
      assert.ok(
        text.includes(`<= ${maxUnitIdLength}`) ||
          text.includes(`-le ${maxUnitIdLength}`) ||
          text.includes(`> ${maxUnitIdLength}`),
        `${file} does not enforce the ${maxUnitIdLength}-character limit`,
      );
    }
  }
});

test('the coordinator checks every selected unit ID and rejects collisions', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/deploy-oxide.yml'), 'utf8');
  assert.equal(workflow.split(`=~ ${unitIdPattern.source}`).length - 1, unitKinds.length);
  assert.ok(workflow.includes('Duplicate unit ID: $id'));
});

test('the coordinator derives all new IDs from the vN dispatch input', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/deploy-oxide.yml'), 'utf8');
  assert.match(workflow, /unit_version:\n\s+description:/);
  assert.ok(workflow.includes('UNIT_VERSION =~ ^v[1-9][0-9]*$'));
  for (const prefix of Object.values(unitPrefix)) {
    assert.ok(workflow.includes(`format('${prefix}-{0}', inputs.unit_version)`), `${prefix} does not use unit_version`);
  }
});

test('the deployment loader recognizes unit prefixes and requires a kind for custom IDs', async () => {
  const module = await import('../lib/aws_param_helpers.js');
  for (const kind of ['fleet', 'relayer', 'name-stack'] as const) {
    const prefix = unitPrefix[kind === 'name-stack' ? 'nameStack' : kind];
    assert.equal(module.unitKind(`${prefix}-v1`), kind);
  }
  assert.throws(() => module.unitKind('sky-v2'), /Pass --kind/);
  assert.equal(module.unitKind('sky-v2', 'name-stack'), 'name-stack');
});
