// TS mirror of the on-chain `OxideExitFixedProfitSubsidyManager._quoteBatch`. Self-contained: it prices
// the batch's gas from the same measured config the L1 contract uses (Pool + portal + its own gas, with
// calldata priced as per-component gas). It is different from the relayer's tx-gas estimate.
// Keep in lockstep with the Solidity.
import { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { OxideExitFixedProfitSubsidyManagerContract } from '@oxide/l1-contracts';
import { RewardContext } from '@oxide/l1-contracts/pool.js';
import {
  PROCESSOR_SELECTORS,
  PROVER_SELECTORS,
  REFUND_FROZEN_NOTES_SELECTOR,
  REFUND_WITHDRAWAL_SELECTOR,
  WITHDRAW_SELECTOR,
  decodePolicy,
} from '@oxide/oxide-client/selectors.js';

import * as poolGasModel from '@atlatl/atlatl-js/pool_gas_model/config.js';
import { BatchQuote, QuoteInputs, SubsidyModel } from '@atlatl/atlatl-js/subsidy_model.js';
import type { Hex } from 'viem';

import * as portalConfig from '../../portal_gas_model/config.js';
import * as config from './config.js';

const WAD = 10n ** 18n;

/** Per-selector subsidy economics. Uniform across selectors when set by governance; per-selector on-chain. */
export interface OperationSubsidyConfig {
  fixedProfitToken: bigint;
  maxSubsidyToken: bigint;
}

/** The manager's pricing scalars: the gas-price caps (governance) and `tokenWeiPerEth`, the live
 *  Chainlink ETH/USD rate the manager derives on-chain. */
export interface FixedProfitPricing {
  gasPriceCeilingWei: bigint;
  maxPriorityFeeWei: bigint;
  tokenWeiPerEth: bigint;
}

export interface FixedProfitModelConfig {
  forProver: boolean;
  // The manager's own gas: per-batch quote base (includes the always-fired subsidy `release`) + per-op
  // quote work. Rail-specific; independent of the Pool entrypoint (strict == skip by measurement).
  batchBaseGas: bigint;
  perItemGas: bigint;
  // Once-per-batch first-transaction cold-start (EIP-2929 cold access of the Pool / Portal / Outbox / token
  // / manager / rollup accounts + shared slots).
  coldStartGasPremium: bigint;
  // Extra gas an in-call transfer costs when it writes a recipient's balance slot from zero to non-zero.
  zeroBalanceRecipientGasPremium: bigint;
  operationConfigs: Map<Hex, OperationSubsidyConfig>;
  // The gas-to-token pricing scalars.
  pricing: FixedProfitPricing;
  // Reads the manager's payable balance fresh at quote time. Omit for offline estimation with no chain
  // access — solvency is then assumed.
  readManagerBalance?: () => Promise<bigint>;
  // Reads a recipient's current token balance (processor rail). Omit for offline models with no chain
  // access — the withdrawal-recipient cold-write premium is then skipped (a slight under-estimate).
  readRecipientBalance?: (recipient: Hex) => Promise<bigint>;
}

/**
 * Governance choices the measurement can't produce — mirror what `DeployOxideExitFixedProfitSubsidyManager`
 * reads from env.
 */
export interface FixedProfitBusinessParams {
  fixedProfitToken: bigint;
  maxSubsidyToken: bigint;
  gasPriceCeilingWei: bigint;
  maxPriorityFeeWei: bigint;
  tokenWeiPerEth: bigint;
}

export class FixedProfitSubsidyModel implements SubsidyModel {
  private readonly forProver: boolean;
  private readonly batchBaseGas: bigint;
  private readonly perItemGas: bigint;
  private readonly coldStartGasPremium: bigint;
  private readonly zeroBalanceRecipientGasPremium: bigint;
  private readonly portalOpGas: Map<Hex, { baseGas: bigint; baseCalldataGas: bigint }>;
  private readonly operationConfigs: Map<Hex, OperationSubsidyConfig>;
  private readonly pricing: FixedProfitPricing;
  private readonly readManagerBalance?: () => Promise<bigint>;
  private readonly readRecipientBalance?: (recipient: Hex) => Promise<bigint>;

  constructor(config: FixedProfitModelConfig) {
    this.forProver = config.forProver;
    this.batchBaseGas = config.batchBaseGas;
    this.perItemGas = config.perItemGas;
    this.coldStartGasPremium = config.coldStartGasPremium;
    this.zeroBalanceRecipientGasPremium = config.zeroBalanceRecipientGasPremium;
    this.portalOpGas = portalOpGasConfig(config.forProver);
    this.operationConfigs = config.operationConfigs;
    this.pricing = config.pricing;
    this.readManagerBalance = config.readManagerBalance;
    this.readRecipientBalance = config.readRecipientBalance;
  }

  async quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): Promise<BatchQuote> {
    // The manager's own gas: quote work + settlement calls. This is what the batch tx actually spends inside
    // the manager, so it is the only thing returned for the caller's real-tx gas estimate.
    const subsidyManagerGas = this.batchBaseGas + this.perItemGas * BigInt(contexts.length);

    let premiumGas = 0n;
    if (contexts.length > 0) {
      premiumGas += this.coldStartGasPremium;
    }

    let summedTip = 0n;
    let summedProfit = 0n;
    let summedMaxSubsidy = 0n;
    for (const ctx of contexts) {
      const cfg = this.operationConfigs.get(ctx.operationSelector);
      if (!cfg) {
        throw new Error(`FixedProfitSubsidyModel: no config for selector ${ctx.operationSelector}`);
      }
      summedTip += ctx.tip;
      summedProfit += cfg.fixedProfitToken;
      summedMaxSubsidy += cfg.maxSubsidyToken;
    }

    // Withdrawal-recipient cold-write premium (processor rail only — prover claims don't transfer in-call).
    // The manager charges the zero→non-zero balance SSTORE for each recipient whose settlement balance ends up
    // equal to a single transfer: it must receive exactly one non-zero amount in the batch (two non-zero
    // amounts would leave a balance matching neither) and have started the batch at zero.
    if (!this.forProver && this.readRecipientBalance) {
      const read = this.readRecipientBalance;
      const decoded = contexts.map(ctx => decodePolicy(ctx.operationSelector, ctx.policyData));

      // Recipients credited by exactly one non-zero amount across the batch.
      const nonZeroCredits = new Map<Hex, number>();
      for (const { recipient, recipientAmount } of decoded) {
        if (recipientAmount > 0n) {
          nonZeroCredits.set(recipient, (nonZeroCredits.get(recipient) ?? 0) + 1);
        }
      }
      const singleCreditRecipients = [...nonZeroCredits.entries()]
        .filter(([, count]) => count === 1)
        .map(([recipient]) => recipient);

      // Of those, the ones currently holding zero pay the premium.
      const balances = await Promise.all(singleCreditRecipients.map(r => read(r)));
      const zeroBalanceCount = balances.filter(balance => balance === 0n).length;
      premiumGas += this.zeroBalanceRecipientGasPremium * BigInt(zeroBalanceCount);
    }

    // The on-chain manager adds one `zeroBalanceRecipientGasPremium` per batch when the reward recipient holds
    // no tokens. We deliberately omit it here: a relayer's reward recipient should already be funded in the
    // normal case, and omitting it is safe — if it *is* zero-balance, the on-chain manager quotes MORE subsidy
    // than we estimate, and the profit should remain the same.
    const poolGas = this.flatPoolGas(inputs.allowingSkip, contexts);
    const portalGas = this.flatPortalGas(contexts);
    const totalGas = poolGas + portalGas + subsidyManagerGas + premiumGas;

    const { gasPriceCeilingWei, maxPriorityFeeWei, tokenWeiPerEth } = this.pricing;
    const managerBalance = await this.readManagerBalance?.();
    // Reimburse basefee in full plus a capped priority fee, and never above the absolute ceiling — mirrors the
    // on-chain `min(tx.gasprice, block.basefee + maxPriorityFeeWei, gasPriceCeilingWei)`.
    const tipCap = inputs.baseFeeWei + maxPriorityFeeWei;
    const cap = tipCap < gasPriceCeilingWei ? tipCap : gasPriceCeilingWei;
    const gasPrice = inputs.gasPriceWei < cap ? inputs.gasPriceWei : cap;
    const gasCostToken = (totalGas * gasPrice * tokenWeiPerEth) / WAD;
    const required = summedProfit + gasCostToken;
    const uncapped = required > summedTip ? required - summedTip : 0n;
    const quoted = uncapped < summedMaxSubsidy ? uncapped : summedMaxSubsidy;
    // The manager pays all-or-nothing: if it can't cover the full quote from its balance, it pays 0.
    // Unknown balance (offline estimation) is treated as solvent.
    const subsidy = managerBalance !== undefined && managerBalance < quoted ? 0n : quoted;

    return { subsidyManagerGas, subsidy };
  }

  /** The Pool's flat gas contribution, mirroring the on-chain manager. */
  private flatPoolGas(allowingSkip: boolean, contexts: RewardContext[]): bigint {
    const itemCount = BigInt(contexts.length);
    const base = this.forProver
      ? allowingSkip
        ? poolGasModel.poolProverSkipBatchBaseGas
        : poolGasModel.poolProverStrictBatchBaseGas
      : allowingSkip
        ? poolGasModel.poolProcessorSkipBatchBaseGas
        : poolGasModel.poolProcessorStrictBatchBaseGas;
    const perItem = this.forProver
      ? allowingSkip
        ? poolGasModel.poolProverSkipPerItemGas
        : poolGasModel.poolProverStrictPerItemGas
      : allowingSkip
        ? poolGasModel.poolProcessorSkipPerItemGas
        : poolGasModel.poolProcessorStrictPerItemGas;
    const baseCd = this.forProver
      ? poolGasModel.proverBatchBaseCalldataGas
      : poolGasModel.processorStrictBatchBaseCalldataGas;
    const perItemCd = this.forProver ? poolGasModel.perProverClaimCalldataGas : poolGasModel.perWithdrawalCalldataGas;
    let calldataGas = baseCd + perItemCd * itemCount;
    if (this.forProver) {
      const pathSteps = contexts.reduce((sum, ctx) => sum + ctx.pathLength, 0n);
      calldataGas += portalConfig.perPathStepCalldataGas * pathSteps;
    }
    return base + perItem * itemCount + calldataGas;
  }

  /** The Portal's flat gas contribution, mirroring the on-chain manager's `_perOpGas` + tip release. */
  private flatPortalGas(contexts: RewardContext[]): bigint {
    let gas = 0n;
    let totalTip = 0n;
    for (const ctx of contexts) {
      const op = this.portalOpGas.get(ctx.operationSelector);
      if (!op) {
        throw new Error(`FixedProfitSubsidyModel: no portal gas config for selector ${ctx.operationSelector}`);
      }
      let opGas = op.baseGas + portalConfig.pathStepGas * ctx.pathLength;
      let calldataGas =
        op.baseCalldataGas + (this.forProver ? 0n : portalConfig.perPathStepCalldataGas * ctx.pathLength);
      if (ctx.operationSelector === REFUND_WITHDRAWAL_SELECTOR) {
        opGas += portalConfig.pathStepGas * ctx.pathLength;
        calldataGas += portalConfig.perPathStepCalldataGas * ctx.pathLength;
      }
      if (!this.forProver && ctx.operationSelector === REFUND_FROZEN_NOTES_SELECTOR) {
        const { frozenNoteCount } = decodePolicy(ctx.operationSelector, ctx.policyData);
        opGas += portalConfig.perFrozenNoteGas * frozenNoteCount;
        calldataGas += portalConfig.perFrozenNoteCalldataGas * frozenNoteCount;
      }
      if (
        !this.forProver &&
        (ctx.operationSelector === WITHDRAW_SELECTOR || ctx.operationSelector === REFUND_WITHDRAWAL_SELECTOR)
      ) {
        opGas += portalConfig.outboxConsumeGasPremium;
      }
      gas += opGas + calldataGas;
      totalTip += ctx.tip;
    }
    if (totalTip > 0n) {
      gas += portalConfig.releaseTipGas;
      if (this.forProver) {
        gas += portalConfig.proverReleaseTipGasPremium;
      }
    }
    return gas;
  }
}

/** Per-selector Portal exec + calldata-gas base for a rail, from the measured OxidePortal slice. */
function portalOpGasConfig(forProver: boolean): Map<Hex, { baseGas: bigint; baseCalldataGas: bigint }> {
  const cfg = portalConfig as unknown as Record<string, bigint>;
  const map = new Map<Hex, { baseGas: bigint; baseCalldataGas: bigint }>();
  for (const [sel, suffix] of forProver ? PROVER_SELECTORS : PROCESSOR_SELECTORS) {
    map.set(sel, { baseGas: cfg[`baseGas_${suffix}`], baseCalldataGas: cfg[`baseCalldataGas_${suffix}`] });
  }
  return map;
}

function num(model: Record<string, number>, key: string): bigint {
  const v = model[key];
  if (v === undefined) {
    throw new Error(`fixed-profit model: missing key ${key}`);
  }
  return BigInt(v);
}

/** SM gas from the measured slice (strict == skip by measurement, so the entrypoint doesn't matter). */
function subsidyManagerGas(forProver: boolean): {
  batchBaseGas: bigint;
  perItemGas: bigint;
  coldStartGasPremium: bigint;
} {
  const s = config as unknown as Record<string, number>;
  const railKey = forProver ? 'Prover' : 'Processor';
  return {
    batchBaseGas: num(s, `subsidyManager${railKey}StrictBatchBaseGas`),
    perItemGas: num(s, `subsidyManager${railKey}StrictPerItemGas`),
    coldStartGasPremium: num(s, `${forProver ? 'prover' : 'processor'}ColdStartGasPremium`),
  };
}

/** Assemble the subsidy model for one rail from the measured SM gas slice + governance params. */
export function makeFixedProfitSubsidyModel(
  rail: 'processor' | 'prover',
  params: FixedProfitBusinessParams,
): FixedProfitSubsidyModel {
  const forProver = rail === 'prover';
  const operationConfigs = new Map<Hex, OperationSubsidyConfig>();
  for (const [sel] of forProver ? PROVER_SELECTORS : PROCESSOR_SELECTORS) {
    operationConfigs.set(sel, { fixedProfitToken: params.fixedProfitToken, maxSubsidyToken: params.maxSubsidyToken });
  }
  return new FixedProfitSubsidyModel({
    forProver,
    ...subsidyManagerGas(forProver),
    zeroBalanceRecipientGasPremium: BigInt(config.zeroBalanceRecipientGasPremium),
    operationConfigs,
    pricing: {
      gasPriceCeilingWei: params.gasPriceCeilingWei,
      maxPriorityFeeWei: params.maxPriorityFeeWei,
      tokenWeiPerEth: params.tokenWeiPerEth,
    },
  });
}

/**
 * Build the subsidy model for one rail by reading the deployed manager's config directly.
 */
export async function readFixedProfitSubsidyModel(
  client: ViemClient,
  managerAddress: EthAddress | Hex,
  rail: 'processor' | 'prover',
  // Optional overrides for the deployed manager's on-chain config (read live by default). Omit to
  // mirror the contract exactly; set e.g. a lower gas-price ceiling to estimate more conservatively.
  overrides: Partial<FixedProfitBusinessParams> = {},
  // Recipient token-balance reader for the cold-write premium (processor rail). Omit to read live off the
  // manager's token.
  readRecipientBalance?: (recipient: Hex) => Promise<bigint>,
): Promise<FixedProfitSubsidyModel> {
  const manager = new OxideExitFixedProfitSubsidyManagerContract(client, managerAddress);
  const forProver = rail === 'prover';

  const operationConfigs = new Map<Hex, OperationSubsidyConfig>();
  await Promise.all(
    (forProver ? PROVER_SELECTORS : PROCESSOR_SELECTORS).map(async ([sel]) => {
      const cfg = forProver ? await manager.getProverConfig(sel) : await manager.getProcessorConfig(sel);
      operationConfigs.set(sel, {
        fixedProfitToken: overrides.fixedProfitToken ?? cfg.fixedProfitToken,
        maxSubsidyToken: overrides.maxSubsidyToken ?? cfg.maxSubsidyToken,
      });
    }),
  );

  // TODO(leila): governance can change the pricing via `setPricing` (emits `PricingSet`); subscribe to that event
  // and refresh the cached config. For now we assume the governance config does not change after this read.
  const onChainPricing = await manager.getPricing();
  const pricing: FixedProfitPricing = {
    gasPriceCeilingWei: overrides.gasPriceCeilingWei ?? onChainPricing.gasPriceCeilingWei,
    maxPriorityFeeWei: overrides.maxPriorityFeeWei ?? onChainPricing.maxPriorityFeeWei,
    tokenWeiPerEth: overrides.tokenWeiPerEth ?? onChainPricing.tokenWeiPerEth,
  };

  return new FixedProfitSubsidyModel({
    forProver,
    ...subsidyManagerGas(forProver),
    zeroBalanceRecipientGasPremium: BigInt(config.zeroBalanceRecipientGasPremium),
    operationConfigs,
    pricing,
    readManagerBalance: () => manager.getBalance(),
    // Prover claims don't transfer in-call, so only the processor rail needs recipient balances.
    readRecipientBalance: forProver ? undefined : (readRecipientBalance ?? (recipient => manager.balanceOf(recipient))),
  });
}
