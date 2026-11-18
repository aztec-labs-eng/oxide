import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import {
  factoryBindings,
  parseFactoryPrediction,
  predictPortalAddressOffline,
} from '../bridge_factory/predict_bridge_factory.js';
import {
  address,
  output,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  run,
  stringField,
} from '../lib/commands.js';
import { environmentChain, environmentName } from '../lib/environment.js';
import { l1Rpc, registryL2 } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { type Store, readCurrent, s3Store } from '../lib/unit_record.js';
import { bridgeUnit } from './bridge_receipt.js';
import { deriveClaimFpcAddress } from './derive_claim_fpc_address.js';
import { type BridgeSeedDocument, deploymentSeedSha256, parseSeed, readSeedDocument } from './parse_bridge_seed.js';
import type { BridgeWithdrawalExecutorInputs, FpcFunderInputs } from './withdrawal_executor_pins.js';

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

// The withdrawal subsidy pricing from a bridge seed. Etherplan sets stablecoin pricing; deploy_bridge sets plain flows. The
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

// Bridge Etherplan inputs: the environment's L1 and Registry from environments/profiles/<environment>.json, the bridge's
// seed, the rollup the Registry knows for the seed's rollup version, the bridge factory of the run, and the Portal
// address that factory predicts for the seed's underlying token and caps.
export async function prepareBridgeInputs(args: string[]): Promise<void> {
  const [bridgeIdArg, environment, outputFile, bucket, factoryArg, ...extra] = args;
  requireValue(
    bridgeIdArg && environment && outputFile && bucket && extra.length === 0,
    'usage: prepare_bridge_inputs BRIDGE_ID ENVIRONMENT OUTPUT_FILE RELEASES_BUCKET [BRIDGE_FACTORY_ID]',
  );
  requireValue(
    !output('git', ['status', '--porcelain', '--untracked-files=all']),
    'Bridge deployment requires a clean, committed source tree',
  );
  const destination = requireIgnoredOutput(outputFile, 'Generated bridge variables');
  requireValue(environmentName.test(environment), 'Invalid environment');
  requireValue(bucketPattern.test(bucket), 'Invalid releases bucket');

  const bridgeId = parseUnitId('bridge', bridgeIdArg);
  const mixer = etherplanMixer(environment, 'bridge', bridgeId);
  const store = s3Store(bucket, environment);
  const document = readSeedDocument(environment, bridgeId, runBridgeFactory(store, bridgeId, factoryArg));
  const seedSha256 = deploymentSeedSha256(document);
  const seed = document.deployment;
  const chain = environmentChain(environment);
  const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
  const factoryRevision = readCurrentBridgeFactory(store, seed.bridgeFactory);
  const prediction = process.env.BRIDGE_FACTORY_PREDICTION;
  requireValue(
    factoryRevision || prediction,
    `Bridge factory ${seed.bridgeFactory} has no revision or prepared prediction`,
  );
  const factory = factoryRevision
    ? factoryBindings(factoryRevision.record)
    : parseFactoryPrediction(parseJson(prediction!, 'factory prediction'), environment, seed.bridgeFactory);
  requireValue(
    factory.rollupVersion === seed.rollupVersion,
    'Bridge seed rollup version differs from its bridge factory',
  );
  requireValue(
    factory.rollup.toLowerCase() === l2.rollup.toLowerCase(),
    'Bridge factory Rollup differs from the Registry',
  );
  const portal = predictPortalAddressOffline(
    { ...factory, registryAddress: chain.registryAddress },
    seed.underlyingAddress,
    seed,
  );
  if (factoryRevision)
    requireValue(
      portal.toLowerCase() === predictPortalAddress(factory.portalFactory, seed.underlyingAddress, seed).toLowerCase(),
      'Offline Portal prediction differs from the deployed factory',
    );
  const owner = stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
  requireValue(owner.toLowerCase() === factory.owner.toLowerCase(), 'Portal owner differs from the factory owner');
  const { claimFpc } = document;
  const fpcBeneficiary = await deriveClaimFpcAddress(claimFpc);

  const stablecoinPricing = withdrawalSubsidyPricing(document).stablecoinWithdrawalPricing;
  const fields: [string, unknown][] = [
    ['mixer', mixer],
    ['chainId', chain.chainId],
    ['registryAddress', chain.registryAddress],
    ['registryCodeHash', chain.registryCodeHash],
    ['underlyingAddress', seed.underlyingAddress],
    ['underlyingCodeHash', seed.underlyingCodeHash],
    ['owner', owner],
    ['rollupVersion', seed.rollupVersion],
    ['rollup', l2.rollup],
    ['inbox', l2.inbox],
    ['outbox', l2.outbox],
    ['teeRegistryAddress', factory.teeRegistry],
    ['teeRegistryCodeHash', factory.teeRegistryCodeHash],
    ['portalFactoryAddress', factory.portalFactory],
    ['portalFactoryCodeHash', factory.portalFactoryCodeHash],
    ['frozenNotesRefundVerifier', factory.frozenNotesRefundVerifier],
    ['frozenDepositsRefundVerifier', factory.frozenDepositsRefundVerifier],
    ['unprocessedDepositRefundVerifier', factory.unprocessedDepositRefundVerifier],
    ['portal', portal],
    ['txAmountCap', seed.txAmountCap],
    ['rate', seed.rate],
    ['globalLimit', seed.globalLimit],
    ['fpcBeneficiary', fpcBeneficiary],
    ['withdrawalPriceFeedAddress', seed.withdrawalPriceFeedAddress],
    ['withdrawalPriceFeedCodeHash', seed.withdrawalPriceFeedCodeHash],
    ['plainWithdrawalExecutorFee', seed.withdrawalFee],
    ['subsidyPolicyEnabled', true],
    ['subsidyPerProverClaim', document.policies.pricing.subsidyPerProverClaim],
    ['stablecoinWithdrawalPricing', [stablecoinPricing.startPriceWei, stablecoinPricing.maxSubsidy]],
    ...withdrawalSubsidyPricing(document).withdrawalFlowPricing.map((pricing, flow): [string, unknown] => [
      `plainFlowPricing${flow}`,
      [pricing.startPriceWei, pricing.maxSubsidy],
    ]),
  ];

  // The executor pays out the Portal underlying, and the subsidy it creates reads the token's decimals.
  const asset = seed.underlyingAddress;
  const assetDecimals = Number(
    run('cast', ['call', asset, 'decimals()(uint8)', '--rpc-url', l1Rpc()]).stdout.trim().split(' ')[0],
  );
  const withdrawalExecutor: BridgeWithdrawalExecutorInputs = {
    mixer,
    portal,
    owner,
    priceFeed: seed.withdrawalPriceFeedAddress,
    asset,
    assetDecimals,
    fee: seed.withdrawalFee,
  };
  const fpcFunder: FpcFunderInputs = {
    chainId: chain.chainId,
    registry: chain.registryAddress,
    rollupVersion: seed.rollupVersion,
    l2Beneficiary: fpcBeneficiary,
  };
  const contents = fields.map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join('\n') + '\n';
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, contents, { mode: 0o600 });
  console.log(
    JSON.stringify({
      environment,
      bridgeId,
      mixer,
      workspace: `${environment}__${bridgeId}`,
      owner,
      genesisHash: chain.genesisHash,
      rollupVersion: seed.rollupVersion,
      rollup: l2.rollup,
      bridgeFactoryId: seed.bridgeFactory,
      bridgeFactoryRef: factoryRevision?.ref ?? null,
      factoryBindings: factory,
      portalFactory: factory.portalFactory,
      portalFactoryDeploymentBlock: factoryRevision?.record.portalFactoryDeployment.blockNumber ?? null,
      teeRegistry: factory.teeRegistry,
      frozenNotesRefundVerifier: factory.frozenNotesRefundVerifier,
      frozenDepositsRefundVerifier: factory.frozenDepositsRefundVerifier,
      unprocessedDepositRefundVerifier: factory.unprocessedDepositRefundVerifier,
      frozenNotesRefundVkSha256: factory.frozenNotesRefundVkSha256,
      frozenDepositsRefundVkSha256: factory.frozenDepositsRefundVkSha256,
      unprocessedDepositRefundVkSha256: factory.unprocessedDepositRefundVkSha256,
      portal,
      underlying: seed.underlyingAddress,
      txAmountCap: seed.txAmountCap,
      rate: seed.rate,
      globalLimit: seed.globalLimit,
      seedSha256,
      varFile: destination,
      fpcBeneficiary,
      claimFpcClassId: claimFpc.classId,
      claimFpcSalt: claimFpc.salt,
      claimFpcPasswordHash: claimFpc.passwordHash,
      tokenName: document.token.name,
      tokenSymbol: document.token.symbol,
      tokenDecimals: document.token.decimals,
      withdrawalExecutor,
      fpcFunder,
      ...withdrawalSubsidyPricing(document),
    }),
  );
}

// The token can deploy from predicted bindings. L1 sends still require the published, verified factory revision.
export async function awaitBridgeFactory(args: string[]): Promise<void> {
  const [file, bucket, ...extra] = args;
  requireValue(
    file && bucket && extra.length === 0 && bucketPattern.test(bucket),
    'usage: await_bridge_factory INPUTS_JSON RELEASES_BUCKET',
  );
  const destination = requireIgnoredOutput(file, 'Bridge inputs');
  const inputs = record(parseJson(readFileSync(destination), 'Bridge inputs'), 'Bridge inputs');
  const store = s3Store(bucket, stringField(inputs.environment, 'environment', environmentName));
  const id = parseUnitId('bridgeFactory', stringField(inputs.bridgeFactoryId, 'bridgeFactoryId'));
  const expected = record(inputs.factoryBindings, 'factory bindings');
  const deadline = Date.now() + 100 * 60_000;
  for (;;) {
    const current = readCurrentBridgeFactory(store, id);
    if (current) {
      const actual = factoryBindings(current.record);
      for (const [key, value] of Object.entries(actual))
        requireValue(
          String(value).toLowerCase() === String(expected[key]).toLowerCase(),
          `Published factory differs from predicted ${key}`,
        );
      inputs.bridgeFactoryRef = current.ref;
      inputs.portalFactoryDeploymentBlock = current.record.portalFactoryDeployment.blockNumber;
      writeFileSync(destination, `${JSON.stringify(inputs)}\n`, { mode: 0o600 });
      return;
    }
    requireValue(Date.now() < deadline, `Timed out waiting for bridge factory ${id}`);
    console.error(`Waiting for verified bridge factory ${id}`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
}
