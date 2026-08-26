import { describe, expect, it } from '@jest/globals';

import { DESTROY_SEQUENCE } from './env_graph.js';
import {
  assertEnvironmentDestroyAllowed,
  assertEnvironmentVersionsCovered,
  selectDestroySteps,
} from './environment_destroy.js';

describe('environment destroy policy', () => {
  it('follows each environment automation policy', () => {
    for (const env of ['dev', 'staging'] as const) {
      expect(() => assertEnvironmentDestroyAllowed(env)).not.toThrow();
    }
    expect(() => assertEnvironmentDestroyAllowed('prod')).toThrow(
      "oxide env destroy is unsupported for non-ephemeral environment 'prod'. No resources were changed.",
    );
  });

  it('requires the active last version to be included explicitly', () => {
    expect(() => assertEnvironmentVersionsCovered('dev', ['v1'], 'v1', undefined, undefined)).toThrow(/--version v1/);
    expect(() => assertEnvironmentVersionsCovered('dev', ['v1'], 'v1', undefined, 'v1')).not.toThrow();
  });

  it('refuses shared destruction while any other staged version remains', () => {
    expect(() => assertEnvironmentVersionsCovered('dev', ['v1', 'v2'], 'v2', undefined, 'v2')).toThrow(/v1/);
    expect(() => assertEnvironmentVersionsCovered('dev', [], undefined, undefined, undefined)).not.toThrow();
  });

  it('refuses shared destruction while another cutover is pending', () => {
    expect(() => assertEnvironmentVersionsCovered('dev', [], undefined, 'v2', 'v1')).toThrow(/v2/);
  });
});

describe('selectDestroySteps', () => {
  it('gives every step a unique resume id', () => {
    const ids = DESTROY_SEQUENCE.map(step => step.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('runs the whole sequence when no resume point is named', () => {
    const { steps, done, skipped } = selectDestroySteps(DESTROY_SEQUENCE, { version: 'v1' });
    expect(steps).toHaveLength(DESTROY_SEQUENCE.length);
    expect(done).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it('drops the version step, not the sequence, when no version is named', () => {
    const { steps, skipped } = selectDestroySteps(DESTROY_SEQUENCE, {});
    expect(steps.some(step => step.perVersion)).toBe(false);
    expect(skipped.every(step => step.perVersion)).toBe(true);
    expect(steps.length + skipped.length).toBe(DESTROY_SEQUENCE.length);
  });

  it('resumes at the named step and reports the earlier ones as already done', () => {
    const { steps, done } = selectDestroySteps(DESTROY_SEQUENCE, { version: 'v1', from: 'world-pre' });
    expect(steps.map(step => step.id)).toEqual(['world-pre', 'secret-residue']);
    expect(done.map(step => step.id)).toEqual(
      DESTROY_SEQUENCE.slice(0, DESTROY_SEQUENCE.findIndex(step => step.id === 'world-pre')).map(step => step.id),
    );
  });

  it('resumes without a version, since the version step is already gone by then', () => {
    const { steps } = selectDestroySteps(DESTROY_SEQUENCE, { from: 'resolver-tree' });
    expect(steps[0].id).toBe('resolver-tree');
  });

  it('names the available steps when the resume point does not exist', () => {
    expect(() => selectDestroySteps(DESTROY_SEQUENCE, { version: 'v1', from: 'resolver' })).toThrow(
      /no such destroy step.*resolver-services/s,
    );
  });

  it('refuses a version step as a resume point when no version is named', () => {
    expect(() => selectDestroySteps(DESTROY_SEQUENCE, { from: 'version' })).toThrow(/no such destroy step/);
  });
});
