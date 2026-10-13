import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import { root, run } from '../lib/commands.js';
import { environmentChain, environmentName } from '../lib/environment.js';
import { l1Rpc, registryL2 } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { s3Store } from '../lib/unit_record.js';
import { claimFpcPasswordHash, claimFpcSalt, deriveClaimFpcAddress } from './derive_claim_fpc_address.js';
import { deploymentSeedSha256, parseSeedDocument, seedFile } from './parse_bridge_seed.js';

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
  if (!bridgeIdArg || !environment || !outputFile || !bucket || extra.length) {
    throw new Error('usage: prepare_bridge_inputs BRIDGE_ID ENVIRONMENT OUTPUT_FILE RELEASES_BUCKET');
  }

  function fail(message: string): never {
    throw new Error(message);
  }

  function required(value: unknown, name: string, pattern: RegExp): string {
    if (typeof value !== 'string' || !pattern.test(value)) fail(`Invalid or missing ${name}`);
    return value;
  }

  const address = /^0x[a-fA-F0-9]{40}$/;
  const bytes32 = /^0x[a-fA-F0-9]{64}$/;

  try {
    if (
      execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }).trim()
    ) {
      fail('Bridge deployment requires a clean, committed source tree');
    }
    const destination = path.resolve(outputFile);
    if (!destination.startsWith(`${root}${path.sep}`)) fail('Generated bridge variables must be inside the repository');
    try {
      execFileSync('git', ['check-ignore', '-q', '--', destination], { cwd: root, stdio: 'ignore' });
    } catch {
      fail('Generated bridge variables must be in a gitignored directory');
    }
    if (!environmentName.test(environment)) fail('Invalid environment');
    if (!bucketPattern.test(bucket)) fail('Invalid releases bucket');

    const bridgeId = parseUnitId('bridge', bridgeIdArg);
    const mixer = etherplanMixer(environment, 'bridge', bridgeId);
    const seedBytes = readFileSync(seedFile(environment, bridgeId));
    const document = parseSeedDocument(JSON.parse(seedBytes.toString('utf8')));
    const seedSha256 = deploymentSeedSha256(document);
    const seed = document.deployment;
    const chain = environmentChain(environment);
    const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
    const factoryRevision = readCurrentBridgeFactory(s3Store(bucket, environment), seed.bridgeFactory);
    if (!factoryRevision) fail(`Bridge factory ${seed.bridgeFactory} has no revision; deploy it first`);
    const factory = factoryRevision.record;
    if (factory.rollupVersion !== seed.rollupVersion) fail('Bridge seed rollup version differs from its bridge factory');
    if (factory.rollup.toLowerCase() !== l2.rollup.toLowerCase()) fail('Bridge factory Rollup differs from the Registry');
    const portal = predictPortalAddress(factory.portalFactory, seed.underlyingAddress, seed);
    const owner = required(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
    const claimFpcClassId = required(process.env.BRIDGE_CLAIM_FPC_CLASS_ID, 'BRIDGE_CLAIM_FPC_CLASS_ID', bytes32);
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
      ['withdrawalSubsidyEnabled', seed.withdrawalSubsidyEnabled],
      ['subsidyPolicyEnabled', true],
      ['withdrawalSubsidyStartPriceWei', document.policies.pricing.withdrawalSubsidyStartPriceWei],
      ['refundSubsidyStartPriceWei', document.policies.pricing.refundSubsidyStartPriceWei],
      ['maxSubsidyPerWithdrawal', document.policies.pricing.maxSubsidyPerWithdrawal],
      ['maxSubsidyPerRefund', document.policies.pricing.maxSubsidyPerRefund],
      ['subsidyPerProverClaim', document.policies.pricing.subsidyPerProverClaim],
    ];
    if (seed.withdrawalPriceFeedAddress !== null) {
      fields.push(
        ['withdrawalPriceFeedAddress', seed.withdrawalPriceFeedAddress],
        ['withdrawalPriceFeedCodeHash', seed.withdrawalPriceFeedCodeHash],
      );
    }
    if (seed.withdrawalExecutor?.kind === 'sky') {
      for (const [name, pin] of Object.entries(seed.withdrawalExecutor)) {
        if (name === 'kind' || typeof pin === 'string') continue;
        fields.push([`sky${name[0]!.toUpperCase()}${name.slice(1)}Address`, pin.address]);
        fields.push([`sky${name[0]!.toUpperCase()}${name.slice(1)}CodeHash`, pin.codeHash]);
      }
    }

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
      }),
    );
  } catch (error) {
    throw error;
  }
}
