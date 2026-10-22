import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { root } from '../lib/commands.js';
import { environmentChain, environmentName } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { claimFpcPasswordHash, claimFpcSalt, deriveClaimFpcAddress } from './derive_claim_fpc_address.js';
import { deriveL2TokenSalt } from './derive_l2_token_salt.js';
import { deploymentSeedSha256, parseSeedDocument, seedFile } from './parse_bridge_seed.js';

// Bridge Etherplan inputs: the environment's L1 and Registry from environments/profiles/<environment>.json, the bridge's
// seed, and the rollup the Registry knows for the seed's rollup version.
export async function prepareBridgeInputs(args: string[]): Promise<void> {
  const [bridgeIdArg, environment, outputFile, ...extra] = args;
  if (!bridgeIdArg || !environment || !outputFile || extra.length) {
    throw new Error('usage: prepare_bridge_inputs BRIDGE_ID ENVIRONMENT OUTPUT_FILE');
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

    const bridgeId = parseUnitId('bridge', bridgeIdArg);
    const mixer = etherplanMixer(environment, 'bridge', bridgeId);
    const seedBytes = readFileSync(seedFile(environment, bridgeId));
    const document = parseSeedDocument(JSON.parse(seedBytes.toString('utf8')));
    const seedSha256 = deploymentSeedSha256(document);
    const seed = document.deployment;
    const chain = environmentChain(environment);
    // BRIDGE_CLAIM_FPC_CLASS_ID is loaded per L2, so the loader's L2 must be the seed's.
    if (process.env.ROLLUP_VERSION !== undefined && process.env.ROLLUP_VERSION !== seed.rollupVersion) {
      fail(`ROLLUP_VERSION ${process.env.ROLLUP_VERSION} is not the seed's rollup version ${seed.rollupVersion}`);
    }
    const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
    const owner = required(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
    const claimFpcClassId = required(process.env.BRIDGE_CLAIM_FPC_CLASS_ID, 'BRIDGE_CLAIM_FPC_CLASS_ID', bytes32);
    const passwordHash = await claimFpcPasswordHash(process.env.BRIDGE_CLAIM_FPC_PASSWORD ?? '');
    const claimFpcSaltValue = claimFpcSalt(environment, bridgeId);
    const l2TokenSalt = deriveL2TokenSalt(environment, bridgeId);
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
      ['rate', seed.rate],
      ['globalLimit', seed.globalLimit],
      ['fpcBeneficiary', fpcBeneficiary],
      ['fpcFundingCut', seed.fpcFundingCut],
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
    if (seed.teeAttestation) {
      fields.push(
        ['teeAttestationPinned', true],
        ['teeCertManagerAddress', seed.teeAttestation.certManager.address],
        ['teeCertManagerCodeHash', seed.teeAttestation.certManager.codeHash],
        ['teeNitroValidatorAddress', seed.teeAttestation.nitroValidator.address],
        ['teeNitroValidatorCodeHash', seed.teeAttestation.nitroValidator.codeHash],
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
        seedSha256,
        varFile: destination,
        fpcBeneficiary,
        claimFpcClassId,
        claimFpcSalt: claimFpcSaltValue,
        l2TokenSalt,
        tokenName: document.token.name,
        tokenSymbol: document.token.symbol,
        tokenDecimals: document.token.decimals,
      }),
    );
  } catch (error) {
    throw error;
  }
}
