import type { bridgeFactoryInputs } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, record, requireValue, run, stringField } from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { type Store, readCurrent } from '../lib/unit_record.js';
import { bridgeUnit } from './bridge_receipt.js';
import { localNetwork, recordedL2Token, verifyCheckpointedL2Token } from './check_checkpointed_l2_token.js';
import { deriveClaimFpcAddress } from './derive_claim_fpc_address.js';
import { type BridgeSeedDocument, deploymentSeedSha256, parseSeed, readSeedDocument } from './parse_bridge_seed.js';
import { builtTokenArtifact, parseTokenImmutables, predictTokenInstance } from './token_immutables.js';
import {
  type BridgeWithdrawalExecutorInputs,
  computeWithdrawalExecutorPins,
  fpcFunderAddress,
  resolveWithdrawalExecutorInputs,
} from './withdrawal_executor_pins.js';

// The address PortalFactory.predictPortalAddress gives for an underlying token and the Portal caps. It does not
// depend on the L2 token, so the token can commit to it before the Portal exists.
export function predictPortalAddress(
  portalFactory: string,
  underlying: string,
  caps: { txAmountCap: string; rate: string; globalLimit: string },
  rpc = l1Rpc(),
): string {
  const result = run('cast', [
    'call',
    portalFactory,
    'predictPortalAddress(address,(uint128,uint256,uint256))(address)',
    underlying,
    `(${caps.txAmountCap},${caps.rate},${caps.globalLimit})`,
    '--rpc-url',
    rpc,
  ]).stdout.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(result)) throw new Error(`PortalFactory returned an invalid Portal: ${result}`);
  return result;
}

// The bridge factory of a bridge run. A bridge keeps its factory for the life of its ID, so a bridge with a revision
// uses the factory of that revision, and `requested`, when given, must be it. A new bridge needs `requested`.
export function runBridgeFactory(store: Store, bridgeId: string, requested: string | undefined): string {
  const current = readCurrent(store, bridgeUnit, bridgeId);
  const bound = current ? parseSeed(store.fetch(current.record.seed)).bridgeFactory : undefined;
  const factory = requested ? parseUnitId('bridgeFactory', requested, 'BRIDGE_FACTORY_ID') : bound;
  requireValue(factory, `bridge ${bridgeId} has no revision; give its bridge factory`);
  requireValue(
    bound === undefined || bound === factory,
    `bridge ${bridgeId} belongs to bridge factory ${bound}, not ${factory}; a new factory needs a new bridge ID`,
  );
  return factory;
}

export type SubsidyPricing = { startPriceWei: string; maxSubsidy: string };

// The pricing set after root apply on each withdrawal subsidy of a bridge, from the pricing policy of its seed. The
// plain withdrawal executor's subsidy has a pricing for each flow, in IExecutor.Flow order: the withdrawal, then the
// three refunds. The stablecoin withdrawal executor's subsidy pays only withdrawals, and it has its own withdrawal
// pricing in the seed. A seed without the withdrawal subsidy keeps zero pricing, so the subsidies pay nothing.
export function withdrawalSubsidyPricing(document: BridgeSeedDocument): {
  withdrawalFlowPricing: SubsidyPricing[];
  stablecoinWithdrawalPricing: SubsidyPricing;
} {
  const { pricing } = document.policies;
  const priced = (startPriceWei: string, maxSubsidy: string): SubsidyPricing =>
    document.deployment.withdrawalSubsidyEnabled
      ? { startPriceWei, maxSubsidy }
      : { startPriceWei: '0', maxSubsidy: '0' };
  const withdrawal = priced(pricing.withdrawalSubsidyStartPriceWei, pricing.maxSubsidyPerWithdrawal);
  const refund = priced(pricing.refundSubsidyStartPriceWei, pricing.maxSubsidyPerRefund);
  return {
    withdrawalFlowPricing: [withdrawal, refund, refund, refund],
    stablecoinWithdrawalPricing: priced(
      pricing.stablecoinWithdrawalSubsidyStartPriceWei,
      pricing.maxSubsidyPerStablecoinWithdrawal,
    ),
  };
}

// The root writer checks factory/Portal predictions against its prepared resources. The token must match the
// built class and seed immutables, and remain published and locked at the checkpointed tip of the intended L2.
export async function bridgeInputs(
  environment: string,
  id: string,
  factoryId: string,
  common: ReturnType<typeof bridgeFactoryInputs>['variables'],
  binding: unknown,
  store: Store,
  teeRegistry: string,
) {
  runBridgeFactory(store, id, factoryId);
  const document = readSeedDocument(environment, id, factoryId);
  const seed = document.deployment;
  requireValue(seed.rollupVersion === common.rollupVersion, `bridge ${id} serves another L2 than its factory`);
  const portalInputs = record(binding, `Portal bindings of ${id}`);
  const portal = stringField(portalInputs.portal, `${id} Portal`, address);
  const portalCodeHash = stringField(portalInputs.portalCodeHash, `${id} Portal code hash`, bytes32);
  const l2Token = stringField(portalInputs.l2Token, `${id} L2 token`, bytes32);
  const pricing = withdrawalSubsidyPricing(document);
  const { classId } = await builtTokenArtifact();
  const immutables = parseTokenImmutables({ portal, teeRegistry, ...document.token, maxNoteAmount: seed.txAmountCap });
  const l2Deployment = record(portalInputs.l2Deployment, `${id} L2 deployment`);
  const token = recordedL2Token({ l2Deployment }, classId, immutables);
  const predicted = await predictTokenInstance(classId, immutables);
  requireValue(
    token.address.toLowerCase() === l2Token.toLowerCase() &&
      predicted.address.toString().toLowerCase() === l2Token.toLowerCase() &&
      token.immutablesHash.toLowerCase() === predicted.immutablesHash.toString().toLowerCase(),
    `L2 token of ${id} differs from its class and immutables`,
  );
  requireValue(
    l2Deployment.locked === true && l2Deployment.verifiedAt === 'checkpointed',
    `L2 token of ${id} is not locked and checkpointed`,
  );
  const checkpoint = await verifyCheckpointedL2Token(
    deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL')),
    { token: l2Token, classId, immutables, chainId: String(common.chainId), rollup: common.rollup },
    localNetwork(),
  );
  const seedSha256 = deploymentSeedSha256(document);
  const current = readCurrent(store, bridgeUnit, id);
  if (current) {
    recordedL2Token(current.record, classId, immutables);
    requireValue(current.record.seed.sha256 === seedSha256, `deployment seed is fixed for bridge ${id}`);
    requireValue(current.record.portal.toLowerCase() === portal.toLowerCase(), `Portal is fixed for bridge ${id}`);
    requireValue(current.record.token.toLowerCase() === l2Token.toLowerCase(), `L2 token is fixed for bridge ${id}`);
    requireValue(
      current.record.rollup.toLowerCase() === common.rollup.toLowerCase(),
      `Rollup is fixed for bridge ${id}`,
    );
  }
  const mixer = etherplanMixer(environment, 'bridge', id);
  const fpcBeneficiary = await deriveClaimFpcAddress(document.claimFpc);
  const assetDecimals = Number(
    run('cast', ['call', seed.underlyingAddress, 'decimals()(uint8)', '--rpc-url', l1Rpc()])
      .stdout.trim()
      .split(' ')[0],
  );
  const withdrawalExecutor: BridgeWithdrawalExecutorInputs = {
    mixer,
    portal,
    owner: common.portalOwner,
    priceFeed: seed.withdrawalPriceFeedAddress,
    asset: seed.underlyingAddress,
    assetDecimals,
    fee: seed.withdrawalFee,
  };
  const funder = {
    chainId: common.chainId,
    registry: common.registryAddress,
    rollupVersion: common.rollupVersion,
    l2Beneficiary: fpcBeneficiary,
  };
  const fpcFunder = fpcFunderAddress(withdrawalExecutor, funder);
  const pins = computeWithdrawalExecutorPins(resolveWithdrawalExecutorInputs(withdrawalExecutor, fpcFunder));
  return {
    id,
    document,
    fpcFunder,
    variables: {
      mixer,
      underlyingAddress: seed.underlyingAddress,
      underlyingCodeHash: seed.underlyingCodeHash,
      withdrawalPriceFeedAddress: seed.withdrawalPriceFeedAddress,
      withdrawalPriceFeedCodeHash: seed.withdrawalPriceFeedCodeHash,
      portal,
      portalCodeHash,
      l2Token,
      txAmountCap: seed.txAmountCap,
      rate: seed.rate,
      globalLimit: seed.globalLimit,
      plainWithdrawalExecutorFee: seed.withdrawalFee,
      fpcBeneficiary,
      fpcInputToken: null as string | null,
      flowPricing: Object.fromEntries(
        pricing.withdrawalFlowPricing.map((value, index) => [
          `flow${index}`,
          { pricing: [value.startPriceWei, value.maxSubsidy], previous: ['0', '0'] },
        ]),
      ),
      stablecoinPricing: [
        pricing.stablecoinWithdrawalPricing.startPriceWei,
        pricing.stablecoinWithdrawalPricing.maxSubsidy,
      ],
      previousStablecoinPricing: ['0', '0'],
      subsidyPolicyEnabled: true,
      subsidyPerProverClaim: document.policies.pricing.subsidyPerProverClaim,
      withdrawalExecutorCodeHash: pins.executorCodeHash,
      withdrawalSubsidyCodeHash: pins.subsidyCodeHash,
    },
    evidence: {
      id,
      seedSha256,
      previous: current?.ref ?? null,
      token: document.token,
      claimFpc: document.claimFpc,
      l2Deployment,
      checkpoint,
      withdrawalExecutor,
      fpcFunder: funder,
      pins,
      ...pricing,
    },
  };
}
