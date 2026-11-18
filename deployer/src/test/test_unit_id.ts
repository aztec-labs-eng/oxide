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

test('unit IDs are lowercase DNS labels of at most 32 characters', () => {
  assert.equal(parseUnitId('bridge', 'brg-v8'), 'brg-v8');
  assert.equal(parseUnitId('channel', 'chn-v1'), 'chn-v1');
  for (const id of ['a', '1', 'a-v1', 'brg-sky-v3', 'abcd-v4', 'flt-v8', 'brg-v01', 'brg-008']) {
    assert.equal(parseUnitId('bridge', id), id);
  }
  assert.equal(parseUnitId('entry', `dep-${'1'.repeat(maxUnitIdLength - 4)}`).length, maxUnitIdLength);
  for (const bad of [
    '',
    'brg-',
    '-brg',
    'BRG-v8',
    'brg-v8 ',
    'brg_v8',
    'brg.v8',
    `dep-${'1'.repeat(maxUnitIdLength - 3)}`,
    8,
    undefined,
  ]) {
    assert.throws(() => parseUnitId('bridge', bad), /bridge ID/, String(bad));
  }
  assert.throws(() => parseUnitId('fleet', 'bad_id', 'FLEET_ID'), /FLEET_ID must be a lowercase DNS label/);
});

test('the scope and the Etherplan mixer combine the environment and the ID', () => {
  assert.equal(unitScope('dev', 'fleet', 'flt-v8'), 'dev/flt-v8');
  assert.equal(unitScope('dev', 'fleet', 'sky-v8'), 'dev/sky-v8');
  assert.equal(etherplanMixer('dev', 'nameCore', 'nc-v8'), 'oxide/dev/nc-v8');
  assert.throws(() => etherplanMixer('Dev', 'nameCore', 'nc-v8'), /environment/);
  assert.throws(() => etherplanMixer('dev', 'nameCore', 'bad_id'), /nameCore ID/);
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
  assert.equal(run('bridge', 'brg-sky-v3').stdout.trim(), 'brg-sky-v3');
  assert.match(run('bridge', 'brg_dev_v8').stderr, /bridge ID must be a lowercase DNS label/);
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
    'deployer/bash/lib/relayer_common.sh': { grammars: [anyUnit], length: true },
    'deployer/bash/bridge/prepare_bridge_deployment.sh': { grammars: [environment] },
    'infra/tee/platform/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/tee/services/variables.tf': {
      grammars: [`"${anyUnit}"`, `"${environment}"`, 'deployments/bridge-factory/', bridgeSuffix],
      length: true,
    },
    'infra/tee/releases/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/relayer/foundation/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/relayer/runtime/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/resolver/foundation/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'infra/resolver/runtime/variables.tf': { grammars: [`"${anyUnit}"`, `"${environment}"`], length: true },
    'deployer/bash/lib/snapshot_common.sh': { grammars: [environment] },
    'infra/snapshot/foundation/variables.tf': { grammars: [`"${environment}"`] },
    'infra/snapshot/runtime/variables.tf': { grammars: [`"${environment}"`] },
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
  // Relayer IDs are checked by their own dispatch workflow; the coordinator no longer deploys them.
  assert.equal(workflow.split(`=~ ${unitIdPattern.source}`).length - 1, unitKinds.length);
  assert.ok(workflow.includes('Duplicate unit ID: $id'));
});

test('the coordinator derives default IDs from a short DNS tag', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/deploy-oxide.yml'), 'utf8');
  assert.match(workflow, /unit_tag:\n\s+description:/);
  assert.ok(workflow.includes(`UNIT_TAG =~ ${unitIdPattern.source} && \${#UNIT_TAG} -le 15`));
  const tagCheck = workflow.match(/^\s*(\[\[ \$UNIT_TAG =~ .* \]\])$/m)?.[1];
  assert.ok(tagCheck);
  for (const tag of ['a', '1', 'v3', 'sky-v3', 'a--b', 'a'.repeat(15)]) {
    assert.equal(spawnSync('bash', ['-c', tagCheck], { env: { UNIT_TAG: tag } }).status, 0, tag);
  }
  for (const tag of ['', '-a', 'a-', 'A', 'a_b', 'a'.repeat(16)]) {
    assert.notEqual(spawnSync('bash', ['-c', tagCheck], { env: { UNIT_TAG: tag } }).status, 0, tag);
  }
  // A feature ID defaults to fea-<key>-<tag>, from the key that selects it.
  assert.ok(workflow.includes('fea-${BASH_REMATCH[1]}-$UNIT_TAG'));
  for (const prefix of Object.values(unitPrefix).filter(prefix => prefix !== 'rly' && prefix !== 'fea')) {
    assert.ok(workflow.includes(`format('${prefix}-{0}', inputs.unit_tag)`), `${prefix} does not use unit_tag`);
  }
  assert.ok(workflow.includes('unitTag: $unitTag'));
});

test('the deployment loader recognizes unit prefixes and requires a kind for custom IDs', async () => {
  const module = await import('../lib/aws_param_helpers.js');
  for (const kind of ['fleet', 'relayer', 'operator'] as const) {
    const prefix = unitPrefix[kind];
    assert.equal(module.unitKind(`${prefix}-v1`), kind);
  }
  assert.throws(() => module.unitKind('sky-v2'), /Pass --kind/);
  assert.equal(module.unitKind('sky-v2', 'operator'), 'operator');
});
