import { RewardContext } from '@oxide/l1-contracts/pool.js';
import {
  PROCESSOR_SELECTORS,
  PROVER_SELECTORS,
  REFUND_FROZEN_NOTES_SELECTOR,
  REFUND_WITHDRAWAL_SELECTOR,
  WITHDRAW_SELECTOR,
  decodePolicy,
} from '@oxide/oxide-client/selectors.js';

import { eip2028CalldataGas } from '@atlatl/atlatl-js/pool_gas_model/index.js';
import { PortalGasModel } from '@atlatl/atlatl-js/portal_gas_model.js';
import type { Hex } from 'viem';

import { RecipientBalanceCache } from '../recipient_balance_cache.js';
import * as smConfig from '../subsidy_managers/fixed_profit_subsidy_model/config.js';
import * as config from './config.js';

interface OperationGas {
  baseGas: bigint;
  baseCalldataGas: bigint;
}

interface OxidePortalGasModelConfig {
  forProver: boolean;
  pathStepGas: bigint;
  perPathStepCalldataGas: bigint;
  perFrozenNoteCalldataGas: bigint;
  perFrozenNoteGas: bigint;
  releaseTipGas: bigint;
  proverReleaseTipGasPremium: bigint;
  outboxConsumeGasPremium: bigint;
  coldStartGasPremium: bigint;
  zeroBalanceRecipientGasPremium: bigint;
  operationConfigs: Map<Hex, OperationGas>;
  recipientBalances?: RecipientBalanceCache;
}

export class OxidePortalGasModel implements PortalGasModel {
  constructor(private readonly config: OxidePortalGasModelConfig) {}

  async batchGas(contexts: RewardContext[], opData?: Hex[]): Promise<bigint> {
    const c = this.config;
    // The greedy profitability pass opens with an empty-batch quote before growing the batch, so an empty
    // batch marks the pass boundary: drop the shared balance cache so this pass reads fresh chain state.
    if (contexts.length === 0) {
      c.recipientBalances?.reset();
    }
    let gas = 0n;
    let totalTip = 0n;
    for (let i = 0; i < contexts.length; i++) {
      gas += this.perOpGas(contexts[i], opData?.[i]);
      totalTip += contexts[i].tip;
    }
    if (totalTip > 0n) {
      gas += c.releaseTipGas;
      if (c.forProver) {
        gas += c.proverReleaseTipGasPremium;
      }
    }
    // Once-per-batch cold-start: this batch tx is the first to touch the Pool / Portal / Outbox / token /
    // rollup accounts + shared slots, paying EIP-2929 cold access the warm per-op terms exclude.
    if (contexts.length > 0) {
      gas += c.coldStartGasPremium;
    }
    gas += await this.recipientColdWriteGas(contexts);
    return gas;
  }

  /**
   * The zero→non-zero recipient balance SSTORE the processor rail's in-call transfers pay.
   */
  private async recipientColdWriteGas(contexts: RewardContext[]): Promise<bigint> {
    const c = this.config;
    if (c.forProver || !c.recipientBalances) {
      return 0n;
    }
    const balances = c.recipientBalances;
    const funded = new Set<Hex>();
    for (const ctx of contexts) {
      const { recipient, recipientAmount } = decodePolicy(ctx.operationSelector, ctx.policyData);
      if (recipientAmount > 0n) {
        funded.add(recipient);
      }
    }
    const premiums = await Promise.all(
      [...funded].map(async recipient =>
        (await balances.balanceOf(recipient)) === 0n ? c.zeroBalanceRecipientGasPremium : 0n,
      ),
    );
    return premiums.reduce((sum, p) => sum + p, 0n);
  }

  private perOpGas(ctx: RewardContext, opData?: Hex): bigint {
    const c = this.config;
    const op = c.operationConfigs.get(ctx.operationSelector);
    if (!op) {
      throw new Error(`OxidePortalGasModel: no config for selector ${ctx.operationSelector}`);
    }
    const isRefundWithdrawal = ctx.operationSelector === REFUND_WITHDRAWAL_SELECTOR;
    const isRefundFrozenNotes = !c.forProver && ctx.operationSelector === REFUND_FROZEN_NOTES_SELECTOR;
    const frozenNoteCount = isRefundFrozenNotes
      ? decodePolicy(ctx.operationSelector, ctx.policyData).frozenNoteCount
      : 0n;

    let gas = op.baseGas + c.pathStepGas * ctx.pathLength;
    if (isRefundWithdrawal) {
      gas += c.pathStepGas * ctx.pathLength;
    }
    if (isRefundFrozenNotes) {
      gas += c.perFrozenNoteGas * frozenNoteCount;
    }
    // Outbox `consume` cold-bitmap SSTORE, charged per consuming processor op (assumes sparse buckets: each op
    // is the first leaf in its 256-leaf word). Prover claims read membership without consuming.
    if (!c.forProver && (ctx.operationSelector === WITHDRAW_SELECTOR || isRefundWithdrawal)) {
      gas += c.outboxConsumeGasPremium;
    }

    let calldataGas: bigint;
    if (opData !== undefined) {
      // Price the op's calldata from the real bytes when supplied.
      calldataGas = eip2028CalldataGas(opData);
    } else {
      // Otherwise reconstruct from the L1-measured per-selector base plus the variable-length words the op embeds.
      calldataGas = op.baseCalldataGas + (c.forProver ? 0n : c.perPathStepCalldataGas * ctx.pathLength);
      if (isRefundWithdrawal) {
        calldataGas += c.perPathStepCalldataGas * ctx.pathLength;
      }
      if (isRefundFrozenNotes) {
        calldataGas += c.perFrozenNoteCalldataGas * frozenNoteCount;
      }
    }
    return gas + calldataGas;
  }
}

function num(key: string): bigint {
  const v = (config as unknown as Record<string, number>)[key];
  if (v === undefined) {
    throw new Error(`OxidePortal gas model: missing key ${key}`);
  }
  return BigInt(v);
}

/**
 * Build the OxidePortal gas model for one rail from the measured OxidePortal slice.
 * @param `recipientBalances` Only used by the processor rail to price the per-op recipient cold-write against
 *         live balances; omit it to skip that premium.
 */
export function makeOxidePortalGasModel(
  rail: 'processor' | 'prover',
  opts: { recipientBalances?: RecipientBalanceCache } = {},
): OxidePortalGasModel {
  const forProver = rail === 'prover';
  const operationConfigs = new Map<Hex, OperationGas>();
  for (const [sel, suffix] of forProver ? PROVER_SELECTORS : PROCESSOR_SELECTORS) {
    operationConfigs.set(sel, {
      baseGas: num(`baseGas_${suffix}`),
      baseCalldataGas: num(`baseCalldataGas_${suffix}`),
    });
  }
  return new OxidePortalGasModel({
    forProver,
    pathStepGas: num('pathStepGas'),
    perPathStepCalldataGas: num('perPathStepCalldataGas'),
    perFrozenNoteCalldataGas: num('perFrozenNoteCalldataGas'),
    perFrozenNoteGas: num('perFrozenNoteGas'),
    releaseTipGas: num('releaseTipGas'),
    proverReleaseTipGasPremium: num('proverReleaseTipGasPremium'),
    outboxConsumeGasPremium: num('outboxConsumeGasPremium'),
    coldStartGasPremium: forProver ? smConfig.proverColdStartGasPremium : smConfig.processorColdStartGasPremium,
    zeroBalanceRecipientGasPremium: smConfig.zeroBalanceRecipientGasPremium,
    operationConfigs,
    recipientBalances: forProver ? undefined : opts.recipientBalances,
  });
}
