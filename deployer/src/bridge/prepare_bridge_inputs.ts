import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import {
  address,
  bytes32,
  output,
  parseJson,
  requireIgnoredOutput,
  requireValue,
  run,
  stringField,
} from '../lib/commands.js';
import { environmentChain, environmentName } from '../lib/environment.js';
import { l1Rpc, registryL2 } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { s3Store } from '../lib/unit_record.js';
import { claimFpcPasswordHash, claimFpcSalt, deriveClaimFpcAddress } from './derive_claim_fpc_address.js';
import { deploymentSeedSha256, environmentToken, parseSeedDocument, seedFile } from './parse_bridge_seed.js';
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

// Bridge Etherplan inputs: the environment's L1 and Registry from environments/profiles/<environment>.json, the bridge's
// seed, the rollup the Registry knows for the seed's rollup version, the seed's bridge factory, and the Portal address
// that factory predicts for the seed's underlying token and caps.
export async function prepareBridgeInputs(args: string[]): Promise<void> {
  const [bridgeIdArg, environment, outputFile, bucket, ...extra] = args;
  requireValue(
    bridgeIdArg && environment && outputFile && bucket && extra.length === 0,
    'usage: prepare_bridge_inputs BRIDGE_ID ENVIRONMENT OUTPUT_FILE RELEASES_BUCKET',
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
  const document = parseSeedDocument(parseJson(readFileSync(seedFile(environment, bridgeId)), 'bridge seed'));
  const seedSha256 = deploymentSeedSha256(document);
  const seed = document.deployment;
  const chain = environmentChain(environment);
  const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
  const factoryRevision = readCurrentBridgeFactory(s3Store(bucket, environment), seed.bridgeFactory);
  requireValue(factoryRevision, `Bridge factory ${seed.bridgeFactory} has no revision; deploy it first`);
  const factory = factoryRevision.record;
  requireValue(
    factory.rollupVersion === seed.rollupVersion,
    'Bridge seed rollup version differs from its bridge factory',
  );
  requireValue(
    factory.rollup.toLowerCase() === l2.rollup.toLowerCase(),
    'Bridge factory Rollup differs from the Registry',
  );
  const portal = predictPortalAddress(factory.portalFactory, seed.underlyingAddress, seed);
  const owner = stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
  const claimFpcClassId = stringField(process.env.BRIDGE_CLAIM_FPC_CLASS_ID, 'BRIDGE_CLAIM_FPC_CLASS_ID', bytes32);
  const passwordHash = await claimFpcPasswordHash(process.env.BRIDGE_CLAIM_FPC_PASSWORD ?? '');
  const claimFpcSaltValue = claimFpcSalt(environment, bridgeId);
  const fpcBeneficiary = await deriveClaimFpcAddress({
    classId: claimFpcClassId,
    passwordHash,
    salt: claimFpcSaltValue,
  });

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
    ['teeRegistryCodeHash', factory.teeRegistryDeployment.codeHash],
    ['portalFactoryAddress', factory.portalFactory],
    ['portalFactoryCodeHash', factory.portalFactoryDeployment.codeHash],
    ['frozenNotesRefundVerifier', factory.frozenNotesRefundVerifier],
    ['frozenDepositRefundVerifier', factory.frozenDepositRefundVerifier],
    ['unprocessedDepositRefundVerifier', factory.unprocessedDepositRefundVerifier],
    ['portal', portal],
    ['txAmountCap', seed.txAmountCap],
    ['rate', seed.rate],
    ['globalLimit', seed.globalLimit],
    ['fpcBeneficiary', fpcBeneficiary],
    ['executorKind', seed.withdrawalExecutor?.kind ?? 'plain'],
    ['withdrawalPriceFeedAddress', seed.withdrawalPriceFeedAddress],
    ['withdrawalPriceFeedCodeHash', seed.withdrawalPriceFeedCodeHash],
    ['subsidyPolicyEnabled', true],
    ['subsidyPerProverClaim', document.policies.pricing.subsidyPerProverClaim],
  ];
  if (seed.withdrawalExecutor?.kind === 'sky') {
    for (const [name, pin] of Object.entries(seed.withdrawalExecutor)) {
      if (name === 'kind' || typeof pin === 'string') continue;
      fields.push([`sky${name[0]!.toUpperCase()}${name.slice(1)}Address`, pin.address]);
      fields.push([`sky${name[0]!.toUpperCase()}${name.slice(1)}CodeHash`, pin.codeHash]);
    }
  }

  // The executor pays out the environment's token, and the subsidy it creates reads the token's decimals.
  const asset = environmentToken(seed);
  const assetDecimals = Number(
    run('cast', ['call', asset, 'decimals()(uint8)', '--rpc-url', l1Rpc()]).stdout.trim().split(' ')[0],
  );
  const sky = seed.withdrawalExecutor;
  const executor = { mixer, portal, owner, priceFeed: seed.withdrawalPriceFeedAddress, asset, assetDecimals };
  const fpcFunder: FpcFunderInputs | null = sky
    ? null
    : {
        chainId: chain.chainId,
        registry: chain.registryAddress,
        rollupVersion: seed.rollupVersion,
        l2Beneficiary: fpcBeneficiary,
      };
  let withdrawalExecutor: BridgeWithdrawalExecutorInputs;
  if (sky) {
    withdrawalExecutor = {
      ...executor,
      kind: 'sky',
      plain: null,
      sky: { dai: sky.dai.address, usds: sky.usds.address, sUsds: sky.sUsds.address, daiUsds: sky.daiUsds.address },
    };
  } else {
    const fee = (10n ** BigInt(assetDecimals) / 10n).toString();
    fields.push(['plainWithdrawalExecutorFee', fee]);
    withdrawalExecutor = { ...executor, kind: 'plain', plain: { fee }, sky: null };
  }
  // The flow pricing that deploy_bridge sets on the subsidy, in IExecutor.Flow order: the withdrawal, then the three
  // refunds. A seed without the withdrawal subsidy keeps zero pricing, so the subsidy pays nothing.
  const { pricing } = document.policies;
  const zero = { startPriceWei: '0', maxSubsidy: '0' };
  const withdrawal = seed.withdrawalSubsidyEnabled
    ? { startPriceWei: pricing.withdrawalSubsidyStartPriceWei, maxSubsidy: pricing.maxSubsidyPerWithdrawal }
    : zero;
  const refund = seed.withdrawalSubsidyEnabled
    ? { startPriceWei: pricing.refundSubsidyStartPriceWei, maxSubsidy: pricing.maxSubsidyPerRefund }
    : zero;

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
      bridgeFactoryRef: factoryRevision.ref,
      portalFactory: factory.portalFactory,
      portalFactoryDeploymentBlock: factory.portalFactoryDeployment.blockNumber,
      teeRegistry: factory.teeRegistry,
      frozenNotesRefundVerifier: factory.frozenNotesRefundVerifier,
      frozenDepositRefundVerifier: factory.frozenDepositRefundVerifier,
      unprocessedDepositRefundVerifier: factory.unprocessedDepositRefundVerifier,
      frozenNotesRefundVkSha256: factory.frozenNotesRefundVkSha256,
      frozenDepositRefundVkSha256: factory.frozenDepositRefundVkSha256,
      unprocessedDepositRefundVkSha256: factory.unprocessedDepositRefundVkSha256,
      portal,
      underlying: seed.underlyingAddress,
      txAmountCap: seed.txAmountCap,
      rate: seed.rate,
      globalLimit: seed.globalLimit,
      seedSha256,
      varFile: destination,
      fpcBeneficiary,
      claimFpcClassId,
      claimFpcSalt: claimFpcSaltValue,
      tokenName: document.token.name,
      tokenSymbol: document.token.symbol,
      tokenDecimals: document.token.decimals,
      withdrawalExecutor,
      fpcFunder,
      withdrawalFlowPricing: [withdrawal, refund, refund, refund],
    }),
  );
}
