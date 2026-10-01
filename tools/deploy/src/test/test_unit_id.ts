import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { root } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { etherplanMixer, maxUnitIdLength, parseUnitId, unitKinds, unitPrefix, unitScope } from '../lib/unit_id.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

test('a unit ID is its kind prefix, a hyphen and digits', () => {
  assert.equal(parseUnitId('bridge', 'brg-008'), 'brg-008');
  assert.equal(parseUnitId('channel', 'chn-1'), 'chn-1');
  assert.equal(parseUnitId('entry', `dep-${'1'.repeat(maxUnitIdLength - 4)}`).length, maxUnitIdLength);
  for (const bad of ['brg-', 'brg-00a', 'flt-008', 'BRG-008', 'brg-008 ', 'brg-dev-008', 'brg_008',
    `brg-${'1'.repeat(maxUnitIdLength - 3)}`, 8, undefined]) {
    assert.throws(() => parseUnitId('bridge', bad), /bridge ID/, String(bad));
  }
  assert.throws(() => parseUnitId('fleet', 'brg-008', 'FLEET_ID'), /FLEET_ID must be flt-<digits>/);
});

test('the scope and the Etherplan mixer combine the environment and the ID', () => {
  assert.equal(unitScope('dev', 'fleet', 'flt-008'), 'dev/flt-008');
  assert.equal(etherplanMixer('dev', 'nameStack', 'ns-008'), 'oxide/dev/ns-008');
  assert.throws(() => etherplanMixer('Dev', 'nameStack', 'ns-008'), /environment/);
  assert.throws(() => etherplanMixer('dev', 'nameStack', 'flt-008'), /nameStack ID/);
});

test('unit_id checks an ID and prints it or its mixer in the target environment', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'unit_id', ...args],
    { encoding: 'utf8', env: { ...process.env, TARGET_ENVIRONMENT: 'dev', AWS_REGION: '' } });
  assert.equal(run('bridge', 'brg-008').stdout.trim(), 'brg-008');
  assert.equal(run('channel', 'chn-008', '--mixer').stdout.trim(), 'oxide/dev/chn-008');
  assert.match(run('bridge', 'brg-dev-008').stderr, /bridge ID must be brg-<digits>/);
  assert.match(run('seed', 'brg-008').stderr, /unknown unit kind: seed/);
  assert.match(run('bridge').stderr, /usage: unit_id/);
});

// Terraform, shell, the SSM loader and the registrar cannot import unit_id.ts, so each carries a literal copy of
// the grammar it enforces. This test is what keeps those copies honest.
test('every literal copy of the ID and environment grammars matches the module', () => {
  const prefixes = unitKinds.map(kind => unitPrefix[kind]);
  const anyUnit = `^(${prefixes.join('|')})-[0-9]+$`;
  const one = (kind: typeof unitKinds[number]) => `^${unitPrefix[kind]}-[0-9]+$`;
  const bridgePath = `deployments/bridge/${unitPrefix.bridge}-[0-9]+/`;
  const environment = environmentName.source;
  const copies: Record<string, { grammars: string[]; length?: boolean }> = {
    'tools/deploy/bash/etherplan/etherplan_workspace.sh': { grammars: [anyUnit, environment], length: true },
    'infra/root/scripts/deploy_env.mjs': { grammars: [anyUnit], length: true },
    'tools/deploy/bash/lib/resolver_common.sh': { grammars: [one('nameStack'), environment], length: true },
    'tools/deploy/bash/tee/tee_release_prepare.sh': { grammars: [one('fleet')], length: true },
    'tools/deploy/bash/bridge/prepare_bridge_deployment.sh': { grammars: [environment] },
    'infra/tee/platform/variables.tf': { grammars: [`"${one('fleet')}"`, `"${environment}"`], length: true },
    'infra/tee/services/variables.tf': { grammars: [`"${one('fleet')}"`, `"${environment}"`, bridgePath], length: true },
    'infra/tee/releases/variables.tf': { grammars: [`"${one('fleet')}"`, `"${environment}"`], length: true },
    'infra/relayer/foundation/variables.tf': { grammars: [`"${one('relayer')}"`, `"${environment}"`], length: true },
    'infra/relayer/runtime/variables.tf': { grammars: [`"${one('relayer')}"`, `"${environment}"`], length: true },
    'infra/resolver/foundation/variables.tf': { grammars: [`"${one('nameStack')}"`, `"${environment}"`], length: true },
    'infra/resolver/runtime/variables.tf': { grammars: [`"${one('nameStack')}"`, `"${environment}"`], length: true },
    'yarn-project/tee-registrar/src/verification.ts': { grammars: [bridgePath] },
  };
  for (const [file, expected] of Object.entries(copies)) {
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const grammar of expected.grammars) assert.ok(text.includes(grammar), `${file} lacks ${grammar}`);
    if (expected.length) {
      assert.ok(text.includes(`<= ${maxUnitIdLength}`) || text.includes(`-le ${maxUnitIdLength}`) ||
        text.includes(`> ${maxUnitIdLength}`), `${file} does not enforce the ${maxUnitIdLength}-character limit`);
    }
  }
});

test('the SSM loader stack prefixes are unit prefixes', () => {
  const catalog = JSON.parse(readFileSync(path.join(root, 'infra/root/env.json'), 'utf8')) as
    { stacks: Record<string, string> };
  const known = unitKinds.map(kind => `${unitPrefix[kind]}-`);
  for (const [stack, prefix] of Object.entries(catalog.stacks)) {
    assert.ok(known.includes(prefix), `env.json stack ${stack} uses prefix ${prefix}, which no unit kind has`);
  }
});
