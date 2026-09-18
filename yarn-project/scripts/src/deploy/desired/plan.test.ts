import { afterEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type Observation,
  type PlannedNode,
  assertApplicable,
  assertPlanFresh,
  canonicalJson,
  digest,
  readPlan,
  savePlan,
  selectResources,
  writePlan,
} from './plan.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true });
  }
});

const node = (id: string, dependencies: string[] = [], observation: Partial<Observation> = {}): PlannedNode => ({
  resource: { id, kind: 'l1-contract', dependencies, inputs: { salt: id, initcode: '0x1234' }, operation: 'converge' },
  baseline: { state: null, complete: false, delta: { create: id }, ...observation },
});
const plan = (nodes: PlannedNode[], targets: string[] = []) =>
  savePlan(
    {
      environment: 'staging',
      desiredDigest: digest('desired'),
      implementationDigest: digest('implementation'),
      nodes,
      targets,
    },
    '2026-09-16T00:00:00.000Z',
  );

describe('saved deployment review', () => {
  test('an artifact target excludes predicted chain deployments but includes its actual prerequisites', () => {
    const nodes = [
      node('external/network'),
      node('labels/v10/l1/portal', ['external/network']),
      node('artifacts/v10/enclave', ['external/network']),
      node('labels/v10/fleet', ['labels/v10/l1/portal', 'artifacts/v10/enclave'], {
        blocked: 'Build the enclave first.',
      }),
    ];
    const targeted = plan(nodes, ['artifacts']);
    expect(targeted.selected).toEqual(['external/network', 'artifacts/v10/enclave']);
    expect(() => assertApplicable(targeted)).not.toThrow();
    expect(() => assertApplicable(plan(nodes))).toThrow('Build the enclave first.');
  });

  test('resource targeting includes the complete transitive dependency closure', () => {
    const nodes = [node('token', ['portal']), node('portal', ['pool']), node('pool'), node('unrelated')];
    expect(
      selectResources(
        nodes.map(n => n.resource),
        ['token'],
      ),
    ).toEqual(['pool', 'portal', 'token']);
    expect(() =>
      selectResources(
        nodes.map(n => n.resource),
        ['typo'],
      ),
    ).toThrow('Unknown target');
  });

  test('a lost successful contract response resumes without a completion journal', () => {
    const before = plan([node('pool'), node('portal', ['pool']), node('bind', ['portal'])]);
    const afterPortal = plan([
      node('pool', [], { state: { code: 'pool-runtime' }, complete: true }),
      node('portal', ['pool'], { state: { code: 'portal-runtime', pool: 'pool' }, complete: true }),
      node('bind', ['portal']),
    ]);
    expect(() => assertPlanFresh(before, afterPortal)).not.toThrow();
  });

  test('a changed but incomplete node requires a new saved residual plan', () => {
    const before = plan([node('fleet')]);
    const partial = plan([node('fleet', [], { state: { resources: ['load-balancer'] } })]);
    expect(() => assertPlanFresh(before, partial)).toThrow('fleet changed outside the saved plan');
  });

  test('an unrelated deployment change is refused even when that node is complete', () => {
    const before = plan([node('artifacts/v10'), node('labels/v9')], ['artifacts']);
    const after = plan(
      [node('artifacts/v10'), node('labels/v9', [], { state: { code: 'different' }, complete: true })],
      ['artifacts'],
    );
    expect(() => assertPlanFresh(before, after)).toThrow('labels/v9 changed outside');
  });

  test('a read-only external contract cannot change while a dependent plan is pending', () => {
    const external = node('external', [], { state: { codeHash: 'old' }, complete: true });
    external.resource.operation = 'read';
    const before = plan([external, node('portal', ['external'])]);
    const after = plan([
      { ...external, baseline: { ...external.baseline, state: { codeHash: 'new' } } },
      node('portal', ['external']),
    ]);
    expect(() => assertPlanFresh(before, after)).toThrow('external changed outside');
  });

  test.each(['desiredDigest', 'implementationDigest'] as const)('%s changes invalidate the saved plan', key => {
    const before = plan([node('portal')]);
    const changed = { ...before, [key]: digest('changed') };
    expect(() => assertPlanFresh(before, changed)).toThrow('desired state or deployment implementation changed');
  });

  test('changed resolved inputs invalidate an otherwise unchanged source file', () => {
    const before = plan([node('portal')]);
    const changed = node('portal');
    changed.resource.inputs = { salt: 'portal', initcode: '0x5678' };
    expect(() => assertPlanFresh(before, plan([changed]))).toThrow('resolved deployment graph changed');
  });

  test('a newly failed precondition is refused even when the baseline state has not changed', () => {
    const before = plan([node('portal')]);
    const changed = plan([node('portal', [], { blocked: 'Wrong RPC chain.' })]);
    expect(() => assertPlanFresh(before, changed)).toThrow('Wrong RPC chain');
  });

  test('the saved document round trips, refuses overwrites, and rejects an edited address', () => {
    const directory = mkdtempSync(join(tmpdir(), 'oxide-saved-plan-'));
    directories.push(directory);
    const file = join(directory, 'plan.json');
    const expected = plan([node('portal')]);
    writePlan(file, expected);
    expect(readPlan(file)).toEqual(expected);
    expect(() => writePlan(file, expected)).toThrow();
    const edited = JSON.parse(readFileSync(file, 'utf8'));
    edited.nodes[0].resource.inputs.initcode = '0x5678';
    writeFileSync(file, JSON.stringify(edited));
    expect(() => readPlan(file)).toThrow('checksum');
  });

  test('invalid graphs are rejected before any provider is invoked', () => {
    expect(() => plan([node('duplicate'), node('duplicate')])).toThrow('duplicate');
    expect(() => plan([node('child', ['missing'])])).toThrow('missing dependency');
    expect(() => plan([node('one', ['two']), node('two', ['one'])])).toThrow('dependency cycle');
  });

  test('object key order does not change the plan identity, and non-JSON inputs fail closed', () => {
    expect(digest({ a: 1, b: { c: 'text', d: false } })).toBe(digest({ b: { d: false, c: 'text' }, a: 1 }));
    expect(() => canonicalJson({ secret: undefined })).toThrow('finite JSON');
    expect(() => canonicalJson({ value: Infinity })).toThrow('finite JSON');
    expect(() => canonicalJson({ value: 1n })).toThrow('finite JSON');
  });

  test('input node declaration order does not change dependency order or the saved plan digest', () => {
    const nodes = [node('child', ['parent']), node('parent')];
    expect(plan(nodes)).toEqual(plan([...nodes].reverse()));
  });
});

test('a completed artifact cannot change its stored identity under the same input hash', () => {
  const saved = plan([node('artifact', [], { state: 'first-digest', complete: true })]);
  expect(() =>
    assertPlanFresh(saved, plan([node('artifact', [], { state: 'second-digest', complete: true })])),
  ).toThrow('changed outside');
});

test('a Terraform apply guard detects AWS drift when state serial has not changed', () => {
  const saved = plan([node('root', [], { state: 'same-serial', applyGuard: 'old-resource-state' })]);
  expect(() =>
    assertPlanFresh(saved, plan([node('root', [], { state: 'same-serial', applyGuard: 'changed-resource-state' })])),
  ).toThrow('changed outside');
});

test('default apply leaves publication and trust-locking operations for their own saved plans', () => {
  const nodes = [node('contract'), node('approve', ['contract']), node('manifest', ['approve'])];
  nodes[1].resource.phase = 'approve-pcr0';
  nodes[2].resource.phase = 'publish';
  expect(plan(nodes).selected).toEqual(['contract']);
  const publish = savePlan({
    environment: 'staging',
    desiredDigest: digest('spec'),
    implementationDigest: digest('code'),
    phase: 'publish',
    targets: [],
    nodes,
  });
  expect(publish.selected).toEqual(['contract', 'approve', 'manifest']);
  expect(() => assertApplicable(publish)).toThrow('blocked');
});

describe('separate deployment operations', () => {
  test('a broad label target never selects PCR0 approval or cutover during converge', () => {
    const contract = node('labels/v10/contracts/portal');
    const approval = node('labels/v10/actions/approve', [contract.resource.id]);
    approval.resource.phase = 'approve-pcr0';
    const cutover = node('labels/v10/actions/cutover', [approval.resource.id]);
    cutover.resource.phase = 'cutover';
    const declarations = [contract, approval, cutover].map(n => n.resource);
    expect(selectResources(declarations, ['labels/v10'], 'converge')).toEqual([contract.resource.id]);
    expect(() => selectResources(declarations, [approval.resource.id], 'converge')).toThrow('operation');
    const review = savePlan({
      environment: 'staging',
      desiredDigest: digest('desired'),
      implementationDigest: digest('implementation'),
      phase: 'cutover',
      targets: [cutover.resource.id],
      nodes: [contract, approval, cutover],
    });
    expect(() => assertApplicable(review)).toThrow('blocked');
  });
});

test('an absent operation is an error rather than a successful empty deployment', () => {
  expect(() => selectResources([node('contract').resource], [], 'frontend')).toThrow('no resources');
});

test('an intermediate recovery state cannot bypass a changed apply guard', () => {
  const saved = plan([node('root', [], { state: 'before', applyGuard: 'checked', recoveryStates: ['partial'] })]);
  const changed = plan([node('root', [], { state: 'partial', applyGuard: 'different' })]);
  expect(() => assertPlanFresh(saved, changed)).toThrow('changed outside');
});

test('constructor recovery requires progress by its declared prerequisite', () => {
  const binding = node('binding', ['contract'], {
    state: null,
    recoveryStates: ['constructor'],
    recoveryAfter: ['contract'],
  });
  const saved = plan([node('contract'), binding]);
  const changed = plan([node('contract'), { ...binding, baseline: { ...binding.baseline, state: 'constructor' } }]);
  expect(() => assertPlanFresh(saved, changed)).toThrow('changed outside');
});
