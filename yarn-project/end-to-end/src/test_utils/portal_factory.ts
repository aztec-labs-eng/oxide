import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import * as portalGasConfig from '@oxide/atlatl-oxide/portal_gas_model/config.js';
import * as fixedProfitConfig from '@oxide/atlatl-oxide/subsidy_managers/fixed_profit_subsidy_model/config.js';
import {
  MockV3AggregatorAbi,
  MockV3AggregatorBytecode,
  OxideExitFixedProfitSubsidyManagerAbi,
  OxidePortalContract,
  PoolContract,
  TestERC20Abi,
  TestERC20Bytecode,
  deployFrozenDepositRefundVerifier,
  deployFrozenNotesRefundVerifier,
  deployNitroValidator,
  deployOxideExitFixedProfitSubsidyManager,
  deployOxidePortal,
  deployPool,
  deploySubsidyManager,
  deployUnprocessedDepositRefundVerifier,
} from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { PROCESSOR_SELECTORS, PROVER_SELECTORS } from '@oxide/oxide-client/selectors.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { type PortalContext, type TeeSigner, splitSecpCoord } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import * as poolGasConfig from '@atlatl/atlatl-js/pool_gas_model/config.js';
import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { deployTestCertManager } from './deploy_test_cert_manager.js';
import { generateTestAttestation } from './gen_test_attestation.js';
import { Portal } from './portal.js';
import type { RollupSetup } from './rollup_setup.js';

/**
 * Deploys the TestERC20 used as the portal's underlying L1 asset and mints `mintAmount` to `recipient`.
 * Skips the mint step when `mintAmount` is 0n. The caller is responsible for any subsequent `approve`
 * once the spender (typically the OxidePortal) has been deployed.
 */
async function deployTestToken(
  l1Client: ExtendedViemWalletClient,
  {
    name = 'Test',
    symbol = 'TST',
    recipient = l1Client.account.address,
    mintAmount = 0n,
    logger,
  }: {
    name?: string;
    symbol?: string;
    /** L1 address that receives the minted tokens. */
    recipient?: Hex;
    /** Amount to mint. Pass 0n to deploy without minting. */
    mintAmount?: bigint;
    logger?: Logger;
  },
): Promise<GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>> {
  logger?.info(`Deploying TestERC20: ${name} (${symbol})`);
  const { address: tokenAddress } = await deployL1Contract(l1Client, TestERC20Abi, TestERC20Bytecode, [
    name,
    symbol,
    l1Client.account.address,
  ]);
  const token = getContract({
    address: tokenAddress.toString() as Hex,
    abi: TestERC20Abi,
    client: l1Client,
  });

  if (mintAmount > 0n) {
    logger?.info(`Minting ${mintAmount} ${symbol} to ${recipient}`);
    await l1Client.waitForTransactionReceipt({
      hash: await token.write.mint([recipient, mintAmount]),
    });
  }

  return token;
}

/**
 * Configure a freshly-deployed `OxideExitFixedProfitSubsidyManager` to pay a fixed per-op profit, loading the
 * same measured gas / calldata model the real deploy uses so its quote tracks the actual tx. The model is
 * assembled from the committed config the way `GasModelConfig.sol` does — Pool + subsidy-manager sums for the
 * batch-base / per-item fields, Portal / subsidy-manager values for the rest. With a non-zero
 * `gasPriceCeilingWei` + `tokenWeiPerEth` the subsidy reimburses gas on top of `fixedProfitToken` (so a
 * settled op nets `fixedProfitToken` after tx cost); left at 0 the gas term drops out (subsidy =
 * `fixedProfitToken − tip`). `maxSubsidyToken` caps the per-op subsidy; `subsidyBudget` funds the manager.
 */
async function configureFixedProfitSubsidyManager(
  l1Client: ExtendedViemWalletClient,
  managerAddress: EthAddress,
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>,
  {
    fixedProfitToken,
    maxSubsidyToken,
    subsidyBudget,
    gasPriceCeilingWei,
    logger,
  }: {
    fixedProfitToken: bigint;
    maxSubsidyToken: bigint;
    subsidyBudget: bigint;
    gasPriceCeilingWei: bigint;
    logger?: Logger;
  },
): Promise<void> {
  const manager = getContract({
    address: managerAddress.toString() as Hex,
    abi: OxideExitFixedProfitSubsidyManagerAbi,
    client: l1Client,
  });
  const send = async (hash: Promise<Hex>): Promise<void> => {
    await l1Client.waitForTransactionReceipt({ hash: await hash });
  };
  const portalCfg = portalGasConfig as unknown as Record<string, bigint>;

  const perSelectorGasModel = ([selector, suffix]: readonly [Hex, string]) => ({
    selector,
    gasModel: { baseGas: portalCfg[`baseGas_${suffix}`], baseCalldataGas: portalCfg[`baseCalldataGas_${suffix}`] },
  });
  await send(
    manager.write.setGasModels([
      {
        gasModel: {
          processorStrictBatchBaseGas:
            poolGasConfig.poolProcessorStrictBatchBaseGas + fixedProfitConfig.subsidyManagerProcessorStrictBatchBaseGas,
          processorSkipBatchBaseGas:
            poolGasConfig.poolProcessorSkipBatchBaseGas + fixedProfitConfig.subsidyManagerProcessorSkipBatchBaseGas,
          proverStrictBatchBaseGas:
            poolGasConfig.poolProverStrictBatchBaseGas + fixedProfitConfig.subsidyManagerProverStrictBatchBaseGas,
          processorStrictPerItemGas:
            poolGasConfig.poolProcessorStrictPerItemGas + fixedProfitConfig.subsidyManagerProcessorStrictPerItemGas,
          processorSkipPerItemGas:
            poolGasConfig.poolProcessorSkipPerItemGas + fixedProfitConfig.subsidyManagerProcessorSkipPerItemGas,
          proverStrictPerItemGas:
            poolGasConfig.poolProverStrictPerItemGas + fixedProfitConfig.subsidyManagerProverStrictPerItemGas,
          pathStepGas: portalGasConfig.pathStepGas,
          zeroBalanceRecipientGasPremium: fixedProfitConfig.zeroBalanceRecipientGasPremium,
          perFrozenNoteGas: portalGasConfig.perFrozenNoteGas,
          releaseTipGas: portalGasConfig.releaseTipGas,
          proverReleaseTipGasPremium: portalGasConfig.proverReleaseTipGasPremium,
          outboxConsumeGasPremium: portalGasConfig.outboxConsumeGasPremium,
          processorColdStartGasPremium: fixedProfitConfig.processorColdStartGasPremium,
          proverColdStartGasPremium: fixedProfitConfig.proverColdStartGasPremium,
        },
        calldataGasModel: {
          processorBatchBaseCalldataGas: poolGasConfig.processorStrictBatchBaseCalldataGas,
          proverBatchBaseCalldataGas: poolGasConfig.proverBatchBaseCalldataGas,
          perWithdrawalCalldataGas: poolGasConfig.perWithdrawalCalldataGas,
          perProverClaimCalldataGas: poolGasConfig.perProverClaimCalldataGas,
          perPathStepCalldataGas: portalGasConfig.perPathStepCalldataGas,
          perFrozenNoteCalldataGas: portalGasConfig.perFrozenNoteCalldataGas,
        },
        processor: PROCESSOR_SELECTORS.map(perSelectorGasModel),
        prover: PROVER_SELECTORS.map(perSelectorGasModel),
      },
    ]),
  );

  const opConfig = { fixedProfitToken, maxSubsidyToken };
  await send(
    manager.write.setPricing([
      {
        gasPriceCeilingWei,
        // maxPriorityFee == ceiling, so basefee + cap >= ceiling and pricing stays min(tx.gasprice, ceiling).
        maxPriorityFeeWei: gasPriceCeilingWei,
        processor: PROCESSOR_SELECTORS.map(([selector]) => ({ selector, config: opConfig })),
        prover: PROVER_SELECTORS.map(([selector]) => ({ selector, config: opConfig })),
      },
    ]),
  );
  logger?.info(`Funding fixed-profit subsidy manager ${managerAddress} with ${subsidyBudget}`);
  await send(token.write.mint([managerAddress.toString(), subsidyBudget]));
}

export interface DeployedPortalL1Contracts {
  certManagerAddress: EthAddress;
  nitroValidatorAddress: EthAddress;
  frozenNotesRefundVerifierAddress: EthAddress;
  frozenDepositRefundVerifierAddress: EthAddress;
  unprocessedDepositRefundVerifierAddress: EthAddress;
  /** High-level wrapper around the deployed `OxidePortal`. */
  portal: OxidePortalContract;
  /** High-level wrapper around the deployed `Pool`. Already has the Portal registered. */
  pool: PoolContract;
  subsidyManagerAddress: EthAddress;
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
}

/**
 * Produces independent portals on top of a shared `RollupSetup`. Each portal has its own L1 deployments
 * (TestERC20, Refund HonkVerifier, OxidePortal), its own L2 `OxideTokenContract`,
 * and its own TEE signer; portals share the rollup, accounts, wallet, and aztecNode owned by the
 * `RollupSetup`.
 *
 * Lifecycle:
 *   const rollupSetup = await RollupSetup.create();
 *   const factory     = new PortalFactory(rollupSetup);
 *   const portal      = await factory.deployPortal({ rate, globalLimit, mintAmount });
 *   // ... test body ...
 *   await rollupSetup.teardown();
 */
export class PortalFactory {
  private readonly _portals: Portal[] = [];

  constructor(
    public readonly rollupSetup: RollupSetup,
    private readonly defaultPortalOpts = {
      rate: 0n,
      globalLimit: 10n ** 27n,
    },
  ) {}

  /** Every portal `deployPortal` has produced so far, in deployment order. */
  get portals(): readonly Portal[] {
    return this._portals;
  }

  /**
   * Deploys a fresh, fully-initialised portal against the shared environment:
   *   1. Deploys L1 portal contracts (TestERC20, real Refund HonkVerifier, OxidePortal).
   *   2. Deploys the L2 `OxideTokenContract` bound to the freshly-deployed portal.
   *   3. Calls `portal.initialize` with the L2 portal address.
   *   4. Constructs a fresh TEE signer, registers it on L1 (`portal.registerTee`), waits for the L1 -> L2
   *      message to be indexed, and consumes it on L2 (`consume_signer_registration`).
   *   5. Mints `mintAmount` underlying ERC20 to the L1 deployer and approves the portal.
   *
   * After this returns the test can call `portal.deposit(...)` straight away. The returned `Portal` is
   * also appended to `factory.portals`.
   */
  async deployPortal({
    deployerIndex = 0,
    rate = this.defaultPortalOpts.rate,
    globalLimit = this.defaultPortalOpts.globalLimit,
    mintAmount = 0n,
    token: existingToken,
    signer: existingSigner,
    subsidyManager = 'default',
    fixedProfitToken = 0n,
    maxSubsidyToken = 0n,
    subsidyBudget = 0n,
    gasPriceCeilingWei = 0n,
    tokenWeiPerEth = 0n,
  }: {
    /** Index in the upstream `accounts[]` of the L2 account that deploys the portal contract. Defaults to 0. */
    deployerIndex?: number;
    rate?: bigint;
    globalLimit?: bigint;
    /** Amount of underlying ERC20 minted to the L1 deployer + approved for the portal. */
    mintAmount?: bigint;
    /**
     * Optionally reuse an already-deployed underlying ERC20 (e.g. another portal's `portal.token`)
     * instead of deploying a fresh one. When set, `mintAmount` mints from the shared token rather
     * than deploying. Used to validate per-portal proof binding when only the L2 contract differs.
     */
    token?: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
    /**
     * Optionally reuse an existing TEE signer (e.g. another portal's `portal.signer`). The new portal
     * registers the *same* `(ethAddress, grumpkin pubkey)` on its portal, so a refund proof's
     * TEE signature is recognised across portals — letting tests isolate proof-verifier rejection
     * from `UnregisteredTEE` rejection in cross-portal replay scenarios.
     */
    signer?: TeeSigner;
    /**
     * Which subsidy manager to deploy and bind to the portal. `default` matches the tip up to a cap;
     * `fixedProfit` deploys a `OxideExitFixedProfitSubsidyManager`. Left with `fixedProfitToken` at 0 it quotes
     * no subsidy; set `fixedProfitToken` (+ `maxSubsidyToken`, `subsidyBudget`) to make it pay.
     */
    subsidyManager?: 'default' | 'fixedProfit';
    /**
     * For the `fixedProfit` manager: the per-op profit target. When > 0 the manager is loaded with the measured
     * gas model + funded on every selector. Combined with `gasPriceCeilingWei` + `tokenWeiPerEth` it reimburses
     * gas on top of this profit, so a settled op nets `fixedProfitToken` after tx cost; with those left at 0 the
     * gas term drops out and the subsidy is `fixedProfitToken − tip`.
     */
    fixedProfitToken?: bigint;
    /** For the `fixedProfit` manager: the per-op subsidy cap. Ignored unless `fixedProfitToken > 0`. */
    maxSubsidyToken?: bigint;
    /** For the `fixedProfit` manager: underlying tokens minted to the manager so it can pay out. */
    subsidyBudget?: bigint;
    /** For the `fixedProfit` manager: gas-price ceiling. > 0 turns on gas-cost reimbursement in the subsidy. */
    gasPriceCeilingWei?: bigint;
    /** For the `fixedProfit` manager: token-per-ETH rate for pricing gas. Ignored when the ceiling is 0. */
    tokenWeiPerEth?: bigint;
  } = {}): Promise<Portal> {
    const { context } = this.rollupSetup;
    const { logger } = context;
    const { l1Client, rollupVersion } = context.deployL1ContractsValues;
    const { registryAddress, rollupAddress } = context.deployL1ContractsValues.l1ContractAddresses;
    const deployer = context.accounts[deployerIndex];

    let token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
    if (existingToken) {
      token = existingToken;
      if (mintAmount > 0n) {
        logger.info(`Minting ${mintAmount} from shared TestERC20 to the L1 deployer`);
        await l1Client.waitForTransactionReceipt({
          hash: await token.write.mint([l1Client.account.address, mintAmount]),
        });
      }
    } else {
      token = await deployTestToken(l1Client, { mintAmount, logger });
    }

    // Build a draft signer first — we only need its keys to mint a fixture pinned to them; the
    // real portal context isn't known until the portal + L2 contract exist. `withPortalContext`
    // returns a fresh wrapper around the same key material, so no key churn.
    const draftPortalContext: PortalContext = {
      l1Portal: EthAddress.ZERO,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Portal: AztecAddress.ZERO,
      rollupVersion: BigInt(rollupVersion),
    };
    const draftSigner = existingSigner ?? LocalTeeSigner.random(draftPortalContext);

    logger.info('Generating Nitro attestation fixture pinned to the TEE signer keys');
    // Use L1 chain time, not wall clock. The rollup setup warps L1 forward (advanceToNextEpoch on
    // boot, advanceToEpoch in waitForReceiptProven), so wall-clock-based timestamps quickly fall
    // outside TEE_ATTESTATION_MAX_AGE and trip StaleTEEAttestation in TEERegistrationLib.
    const l1Block = await l1Client.getBlock();
    const fixture = generateTestAttestation({
      pubKeyX: draftSigner.publicKey.x,
      pubKeyY: draftSigner.publicKey.y,
      encPubKeyX: draftSigner.encryptionPublicKey.x,
      encPubKeyY: draftSigner.encryptionPublicKey.y,
      timestampMillis: Number(l1Block.timestamp) * 1000,
      cabundleCount: 1,
    });
    const pcr0 = fixture.summary.pcr0;

    logger.info(
      'Deploying L1 contracts (TestCertManager, real NitroValidator, FrozenNotes + FrozenDeposit + UnprocessedDeposit refund verifiers, OxidePortal)',
    );
    const certManagerAddress = await deployTestCertManager(l1Client, fixture.rootArgs);
    const nitroValidatorAddress = await deployNitroValidator(l1Client, certManagerAddress);

    const frozenNotesRefundVerifierAddress = await deployFrozenNotesRefundVerifier(l1Client);
    const frozenDepositRefundVerifierAddress = await deployFrozenDepositRefundVerifier(l1Client);
    const unprocessedDepositRefundVerifierAddress = await deployUnprocessedDepositRefundVerifier(l1Client);

    const owner = EthAddress.fromString(l1Client.account.address);
    const poolAddress = await deployPool(l1Client, EthAddress.fromString(rollupAddress.toString()), owner);
    const portal = await deployOxidePortal(l1Client, {
      owner,
      pool: poolAddress,
      certManager: certManagerAddress,
      nitroValidator: nitroValidatorAddress,
      underlying: EthAddress.fromString(token.address),
      registry: registryAddress,
      rollupVersion: BigInt(rollupVersion),
      verifiers: {
        frozenNotes: frozenNotesRefundVerifierAddress,
        frozenDeposit: frozenDepositRefundVerifierAddress,
        unprocessedDeposit: unprocessedDepositRefundVerifierAddress,
      },
      rate,
      globalLimit,
    });
    logger.info(`Deployed portal: ${portal.address}`);

    // Both managers price gas via this ETH/USD feed. The fixed-profit manager derives its ETH→token rate from
    // it, so set the feed's answer to report the requested `tokenWeiPerEth` (8-dp feed, 18-dp token → /1e10). The
    // deposit SubsidyManager only needs a codeful feed (these suites never setDepositConfig, so its subsidy is 0).
    const feedAnswer = subsidyManager === 'fixedProfit' ? tokenWeiPerEth / 10n ** 10n : 2500n * 10n ** 8n;
    const { address: priceFeed } = await deployL1Contract(l1Client, MockV3AggregatorAbi, MockV3AggregatorBytecode, [
      8,
      feedAnswer,
    ]);

    const subsidyManagerAddress =
      subsidyManager === 'fixedProfit'
        ? await deployOxideExitFixedProfitSubsidyManager(l1Client, owner, portal.address, priceFeed)
        : await deploySubsidyManager(l1Client, owner, portal.address, priceFeed);

    if (subsidyManager === 'fixedProfit' && fixedProfitToken > 0n) {
      await configureFixedProfitSubsidyManager(l1Client, subsidyManagerAddress, token, {
        fixedProfitToken,
        maxSubsidyToken,
        subsidyBudget,
        gasPriceCeilingWei,
        logger,
      });
    }

    const pool = new PoolContract(l1Client, poolAddress);
    await pool.registerPortal(portal.address, { waitForReceipt: true });
    logger.info(`Registered portal ${portal.address} on pool ${pool.address}`);

    logger.info('Deploying L2 OxideTokenContract bound to the L1 portal');
    const { contract } = await OxideTokenContract.deploy(context.wallet, portal.address, 'OxideToken', 'ATK', 18).send({
      from: deployer,
    });
    logger.info(`OxideTokenContract deployed at ${contract.address}`);

    logger.info('Initializing portal with the L2 portal address');
    await portal.initialize(contract.address.toField(), { waitForReceipt: true });

    // Reify the signer with the real portal context now that we know the portal + l2Portal.
    const portalContext: PortalContext = {
      l1Portal: portal.address,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Portal: contract.address,
      rollupVersion: BigInt(rollupVersion),
    };
    const signer = draftSigner instanceof LocalTeeSigner ? draftSigner.withPortalContext(portalContext) : draftSigner;

    logger.info('Registering TEE on L1 portal against the real Nitro pipeline');
    // Split the COSE_Sign1 doc into (Sig_structure bytes, signature) and pre-compute the staging
    // map key in pure TS. Mirrors `NitroValidator.decodeAttestationTbs` byte-for-byte.
    const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(fixture.attestationCose);

    await portal.approveTeePcr0(hashPcr0(pcr0), { waitForReceipt: true });

    // Stage Nitro CA intermediates + leaf cert + COSE-Sign1 verify (SHA-384, then ECDSA) in the
    // cert manager / validator so `registerTee` only does CBOR parsing + storage writes. Under
    // EIP-7883 (osaka) the COSE verify must be split across two staging txs to fit per-tx limits;
    // mirrors `scripts/src/deploy/register_enclave.ts`.
    const { ca, client, leafCertHash } = getCertStagingEntries(fixture.attestationCose);
    for (const { cert, parentCertHash } of ca) {
      await portal.verifyTeeCACert(cert, parentCertHash, { waitForReceipt: true });
    }
    await portal.verifyTeeClientCert(client.cert, client.parentCertHash, { waitForReceipt: true });
    await portal.verifyTeeAttestationHash(attestationTbs, { waitForReceipt: true });
    await portal.verifyTeeAttestationSig(attestationTbsKeccak, signature, leafCertHash, { waitForReceipt: true });

    const { event: teeAddedEvent } = await portal.registerTee(
      attestationTbs,
      signature,
      signer.publicKey.x,
      signer.publicKey.y,
      signer.encryptionPublicKey.x,
      signer.encryptionPublicKey.y,
      { waitForReceipt: true },
    );
    if (!teeAddedEvent) {
      throw new Error('Could not locate TEEAdded event in L1 receipt');
    }
    const registrationMessageKey = teeAddedEvent.messageKey;
    const registrationLeafIndex = teeAddedEvent.leafIndex;

    logger.info('Advancing L2 so the registration message is indexed and consumable');
    await this.rollupSetup.makeInboxMessageConsumable(registrationMessageKey);

    logger.info('Consuming registration message on L2');
    const { hi: xHi, lo: xLo } = splitSecpCoord(signer.publicKey.x);
    const { hi: yHi, lo: yLo } = splitSecpCoord(signer.publicKey.y);
    await contract.methods
      .consume_signer_registration(xHi, xLo, yHi, yLo, new Fr(registrationLeafIndex))
      .send({ from: deployer });

    if (mintAmount > 0n) {
      logger.info(`Approving portal to spend ${mintAmount} TestERC20 from the L1 deployer`);
      await l1Client.waitForTransactionReceipt({
        hash: await token.write.approve([portal.address.toString(), mintAmount]),
      });
    }

    const l1Contracts: DeployedPortalL1Contracts = {
      certManagerAddress,
      nitroValidatorAddress,
      frozenNotesRefundVerifierAddress,
      frozenDepositRefundVerifierAddress,
      unprocessedDepositRefundVerifierAddress,
      portal,
      pool,
      subsidyManagerAddress,
      token,
    };
    const portalInstance = new Portal(this.rollupSetup, l1Contracts, contract, portalContext, signer, deployer);
    this._portals.push(portalInstance);
    return portalInstance;
  }
}
