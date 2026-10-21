import { createLogger } from '@aztec-labs/foundation/log';

import type { Hex } from 'viem';

import { type Probe, ProbeSkipped, type StepFn } from '../runner.js';

export type RefundKind = 'frozen_notes' | 'frozen_deposit' | 'unprocessed_deposit';

/** One refund of the probe account on one portal. */
export interface RefundCase {
  readonly kind: RefundKind;
  /**
   * Finds the notes or checks that the deposit has the expected refund kind. It throws `ProbeSkipped` when the case
   * has no seed of that kind.
   */
  find(): Promise<void>;
  /** Builds the refund calldata: the proof and the TEE signature. */
  build(): Promise<Hex>;
  /** Simulates the portal refund with `eth_call`. It never sends a transaction. */
  call(data: Hex): Promise<void>;
}

export interface PortalRefunds {
  readonly portal: string;
  isFrozen(): Promise<boolean>;
  prepare(step: StepFn): Promise<RefundCase[]>;
}

const log = createLogger('oxide:probes:refund_dry_run');

/** Dry-runs every refund kind of the probe account on each frozen portal. */
export function refundDryRunProbe(load: () => Promise<PortalRefunds[]>): Probe {
  return {
    name: 'refund_dry_run',
    async run(step) {
      const portals = await step('setup', load);
      const frozen: PortalRefunds[] = [];
      for (const portal of portals) {
        if (await portal.isFrozen()) {
          frozen.push(portal);
        } else {
          log.info(`Portal ${portal.portal} is not frozen; skipping it`);
        }
      }
      if (frozen.length === 0) {
        throw new ProbeSkipped('portal not frozen');
      }
      const failures: string[] = [];
      for (const portal of frozen) {
        failures.push(...(await dryRunPortal(portal, step)));
      }
      if (failures.length > 0) {
        throw new Error(failures.join('; '));
      }
    },
  };
}

async function dryRunPortal(portal: PortalRefunds, step: StepFn): Promise<string[]> {
  let cases: RefundCase[];
  try {
    cases = await step('prepare', () => portal.prepare(step));
  } catch (err) {
    return [`${portal.portal} prepare: ${String(err)}`];
  }
  const failures: string[] = [];
  for (const refund of cases) {
    try {
      await step(`${refund.kind}.find`, () => refund.find());
      const data = await step(`${refund.kind}.build`, () => refund.build());
      await step(`${refund.kind}.eth_call`, () => refund.call(data));
      log.info(`Portal ${portal.portal} accepts the ${refund.kind} refund`);
    } catch (err) {
      if (err instanceof ProbeSkipped) {
        log.warn(`Portal ${portal.portal} ${refund.kind} skipped: ${err.message}`);
        continue;
      }
      failures.push(`${portal.portal} ${refund.kind}: ${String(err)}`);
    }
  }
  return failures;
}
