import { describe, expect, it } from '@jest/globals';

import { ProbeSkipped, type StepFn } from '../runner.js';
import { type PortalRefunds, type RefundCase, type RefundKind, refundDryRunProbe } from './probe.js';

function recordingStep(steps: string[]): StepFn {
  return async (name, fn) => {
    const value = await fn();
    steps.push(name);
    return value;
  };
}

function refundCase(kind: RefundKind, calls: string[], fail?: 'find' | 'build' | 'call'): RefundCase {
  const act = (stage: 'find' | 'build' | 'call') => {
    calls.push(`${kind}.${stage}`);
    return stage === fail ? Promise.reject(new Error(`${stage} failed`)) : Promise.resolve();
  };
  return {
    kind,
    find: () => act('find'),
    build: () => act('build').then(() => '0x1234' as const),
    call: data => {
      expect(data).toBe('0x1234');
      return act('call');
    },
  };
}

function portal(name: string, frozen: boolean, cases: RefundCase[]): PortalRefunds {
  return { portal: name, isFrozen: () => Promise.resolve(frozen), prepare: () => Promise.resolve(cases) };
}

describe('refundDryRunProbe', () => {
  it('skips when no portal is frozen', async () => {
    const probe = refundDryRunProbe(() => Promise.resolve([portal('a', false, [])]));
    await expect(probe.run(recordingStep([]))).rejects.toBeInstanceOf(ProbeSkipped);
  });

  it('finds, builds and calls each refund kind of each frozen portal', async () => {
    const calls: string[] = [];
    const steps: string[] = [];
    const kinds: RefundKind[] = ['frozen_notes', 'frozen_deposit', 'unprocessed_deposit'];
    const probe = refundDryRunProbe(() =>
      Promise.resolve([
        portal(
          'a',
          true,
          kinds.map(kind => refundCase(kind, calls)),
        ),
        portal('b', false, [refundCase('frozen_notes', calls)]),
      ]),
    );
    await probe.run(recordingStep(steps));
    expect(calls).toEqual(kinds.flatMap(kind => [`${kind}.find`, `${kind}.build`, `${kind}.call`]));
    expect(steps).toEqual([
      'setup',
      'prepare',
      ...kinds.flatMap(kind => [`${kind}.find`, `${kind}.build`, `${kind}.eth_call`]),
    ]);
  });

  it('runs the other kinds after a failure and then fails', async () => {
    const calls: string[] = [];
    const probe = refundDryRunProbe(() =>
      Promise.resolve([
        portal('a', true, [refundCase('frozen_notes', calls, 'call'), refundCase('frozen_deposit', calls)]),
      ]),
    );
    await expect(probe.run(recordingStep([]))).rejects.toThrow('a frozen_notes: Error: call failed');
    expect(calls).toContain('frozen_deposit.call');
  });

  it('skips one case and checks the others', async () => {
    const calls: string[] = [];
    const skipped: RefundCase = {
      ...refundCase('frozen_deposit', calls),
      find: () => Promise.reject(new ProbeSkipped('no seed')),
    };
    const steps: string[] = [];
    const probe = refundDryRunProbe(() =>
      Promise.resolve([
        portal('a', true, [refundCase('frozen_notes', calls), skipped, refundCase('unprocessed_deposit', calls)]),
      ]),
    );
    await probe.run(recordingStep(steps));
    expect(calls).not.toContain('frozen_deposit.build');
    expect(calls).toContain('unprocessed_deposit.call');
    expect(steps).not.toContain('frozen_deposit.find');
  });

  it('fails when a frozen portal cannot be prepared', async () => {
    const probe = refundDryRunProbe(() =>
      Promise.resolve([
        { portal: 'a', isFrozen: () => Promise.resolve(true), prepare: () => Promise.reject(new Error('no TEE')) },
      ]),
    );
    await expect(probe.run(recordingStep([]))).rejects.toThrow('a prepare: Error: no TEE');
  });
});
