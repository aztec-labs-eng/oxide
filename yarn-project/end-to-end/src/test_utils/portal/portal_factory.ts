import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';

import {
  OxidePortalContract,
  PlainWithdrawalSubsidyAbi,
  type PortalFactoryContract,
  ProverSubsidyAbi,
  type SIPAFactories,
  StablecoinWithdrawalSubsidyAbi,
  type TeeRegistryContract,
  TestERC20Abi,
  TestERC20Bytecode,
  defaultSweepGasCeilings,
  deployDepositSubsidy,
  deployFrozenDepositsRefundVerifier,
  deployFrozenNotesRefundVerifier,
  deployNitroValidator,
  deployOperationExecutor,
  deployPlainWithdrawalExecutor,
  deployPortalFactory,
  deployProverSubsidy,
  deployStablecoinWithdrawalExecutor,
  deployStablecoinWithdrawalSubsidy,
  deployTeeRegistry,
  deployUnprocessedDepositRefundVerifier,
} from '@oxide/l1-contracts';
import type { WithdrawalExecutor } from '@oxide/oxide-client/executors/plain_withdrawal_executor.js';
import type { StablecoinWithdrawalExecutor } from '@oxide/oxide-client/executors/stablecoin_withdrawal_executor.js';
import { publishAndLockOxideToken } from '@oxide/oxide-client/token.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import type { RollupSetup } from '../rollup/rollup_setup.js';
import { deployTestCertManager } from '../tee/deploy_test_cert_manager.js';
import { LOCAL_DEV_PCR0, generateTestCertChain } from '../tee/gen_test_attestation.js';
import { LocalEnclave } from '../tee/local_enclave.js';
import { type TeeAttestationChain, registerTeeSigner } from '../tee/register_tee_signer.js';
import { Portal } from './portal.js';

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

export interface SubsidyPricing {
  withdrawalSubsidyStartPriceWei?: bigint;
  refundSubsidyStartPriceWei?: bigint;
  maxSubsidyPerWithdrawal?: bigint;
  maxSubsidyPerRefund?: bigint;
  subsidyPerProverClaim?: bigint;
}

/** Mirrors `IExecutor.Flow`. */
const FLOW_WITHDRAWAL = 0;
const REFUND_FLOWS = [1, 2, 3];

async function configureWithdrawalSubsidy(
  l1Client: ExtendedViemWalletClient,
  withdrawalSubsidyAddress: EthAddress,
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>,
  pricing: SubsidyPricing,
  budget: bigint,
  logger?: Logger,
): Promise<void> {
  const plainWithdrawalSubsidy = getContract({
    address: withdrawalSubsidyAddress.toString() as Hex,
    abi: PlainWithdrawalSubsidyAbi,
    client: l1Client,
  });
  const send = async (hash: Promise<Hex>): Promise<void> => {
    await l1Client.waitForTransactionReceipt({ hash: await hash });
  };

  await send(
    plainWithdrawalSubsidy.write.setFlowPricing([
      FLOW_WITHDRAWAL,
      {
        startPriceWei: pricing.withdrawalSubsidyStartPriceWei ?? 0n,
        maxSubsidy: pricing.maxSubsidyPerWithdrawal ?? 0n,
      },
    ]),
  );
  for (const flow of REFUND_FLOWS) {
    await send(
      plainWithdrawalSubsidy.write.setFlowPricing([
        flow,
        {
          startPriceWei: pricing.refundSubsidyStartPriceWei ?? 0n,
          maxSubsidy: pricing.maxSubsidyPerRefund ?? 0n,
        },
      ]),
    );
  }
  logger?.info(`Funding withdrawal subsidy ${withdrawalSubsidyAddress} with ${budget}`);
  await send(token.write.mint([withdrawalSubsidyAddress.toString(), budget]));
}

/** The stablecoin withdrawal executor's subsidy pays only withdrawals, so it gets the withdrawal pricing. */
async function configureStablecoinWithdrawalSubsidy(
  l1Client: ExtendedViemWalletClient,
  subsidyAddress: EthAddress,
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>,
  pricing: SubsidyPricing,
  budget: bigint,
  logger?: Logger,
): Promise<void> {
  const subsidy = getContract({
    address: subsidyAddress.toString() as Hex,
    abi: StablecoinWithdrawalSubsidyAbi,
    client: l1Client,
  });
  const send = async (hash: Promise<Hex>): Promise<void> => {
    await l1Client.waitForTransactionReceipt({ hash: await hash });
  };
  await send(
    subsidy.write.setPricing([
      {
        startPriceWei: pricing.withdrawalSubsidyStartPriceWei ?? 0n,
        maxSubsidy: pricing.maxSubsidyPerWithdrawal ?? 0n,
      },
    ]),
  );
  logger?.info(`Funding stablecoin withdrawal subsidy ${subsidyAddress} with ${budget}`);
  await send(token.write.mint([subsidyAddress.toString(), budget]));
}

async function configureProverSubsidy(
  l1Client: ExtendedViemWalletClient,
  proverSubsidyAddress: EthAddress,
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>,
  pricing: SubsidyPricing,
  budget: bigint,
  logger?: Logger,
): Promise<void> {
  const proverSubsidy = getContract({
    address: proverSubsidyAddress.toString() as Hex,
    abi: ProverSubsidyAbi,
    client: l1Client,
  });
  const send = async (hash: Promise<Hex>): Promise<void> => {
    await l1Client.waitForTransactionReceipt({ hash: await hash });
  };

  await send(proverSubsidy.write.setSubsidy([pricing.subsidyPerProverClaim ?? 0n]));
  logger?.info(`Funding prover subsidy ${proverSubsidyAddress} with ${budget}`);
  await send(token.write.mint([proverSubsidyAddress.toString(), budget]));
}

export interface DeployedPortalL1Contracts {
  certManagerAddress: EthAddress;
  nitroValidatorAddress: EthAddress;
  frozenNotesRefundVerifierAddress: EthAddress;
  frozenDepositsRefundVerifierAddress: EthAddress;
  unprocessedDepositRefundVerifierAddress: EthAddress;
  /** High-level wrapper around the deployed `OxidePortal`. */
  portal: OxidePortalContract;
  teeRegistry: TeeRegistryContract;
  depositSubsidyAddress: EthAddress;
  withdrawalSubsidyAddress: EthAddress;
  proverSubsidyAddress: EthAddress;
  plainWithdrawalExecutor: WithdrawalExecutor;
  /** Deployed next to `plainWithdrawalExecutor`, with the same fee and its own withdrawal subsidy, as each bridge deploys it. */
  stablecoinWithdrawalExecutor: StablecoinWithdrawalExecutor;
  /** The executor a relayer sends withdrawals through. */
  operationExecutorAddress: EthAddress;
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
}

/** Every test portal's transaction amount cap, and its token's `maxNoteAmount`. */
export const TX_AMOUNT_CAP = 2583n * 10n ** 18n;

/** What every portal of one version shares: one TeeRegistry, one PortalFactory and one registered TEE signer. */
interface PortalVersion {
  l1: Pick<
    DeployedPortalL1Contracts,
    | 'certManagerAddress'
    | 'nitroValidatorAddress'
    | 'frozenNotesRefundVerifierAddress'
    | 'frozenDepositsRefundVerifierAddress'
    | 'unprocessedDepositRefundVerifierAddress'
    | 'teeRegistry'
  >;
  factory: PortalFactoryContract;
  attestation: TeeAttestationChain;
  /** The version's TEE key. Each portal links it to its own domain. */
  signer: LocalTeeSigner;
  /** Where the TeeRegistry recorded `signer`. Unset until the version's first portal registers it. */
  registrationLeafIndex?: bigint;
}

/**
 * Produces independent portals on top of a shared `RollupSetup`. Each portal has its own L1 deployments
 * (TestERC20, Refund HonkVerifier, OxidePortal), its own L2 `OxideTokenContract`,
 * and its own TEE signer; portals share the rollup, accounts, wallet, and aztecNode.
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
  private readonly versions = new Map<Portal, PortalVersion>();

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
   * Deploys a fresh portal against the shared environment:
   *   1. Deploys the L1 contracts the portal uses (TestERC20, real refund HonkVerifiers, TeeRegistry, PortalFactory).
   *   2. Publishes the L2 `OxideTokenContract` for the portal address that the factory predicts.
   *   3. Deploys the portal through the factory, with that L2 token.
   *   4. Constructs a fresh TEE signer, registers it on the `TeeRegistry`, and waits for the
   *      registration message to be in the L1 -> L2 tree.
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
    version: versionPortal,
    subsidyPricing,
    subsidyBudget = 0n,
    sipaFactories,
    priceFeed,
    operationExecutor = EthAddress.ZERO,
    registry,
    plainWithdrawalExecutorFee = { fee: 0n, beneficiary: EthAddress.ZERO },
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
    signer?: LocalEnclave;
    /**
     * Deploy the portal into the version of a portal that this factory deployed before: through its PortalFactory,
     * with its TeeRegistry and its registered TEE signer. The signer is not registered again. Omitted, the portal
     * starts a new version.
     */
    version?: Portal;
    /**
     * Pricing to write onto both withdrawal subsidies. Omitted, the withdrawal subsidies are deployed but left
     * unconfigured and unfunded, so they quote no subsidy and a batch has to live off its tips.
     */
    subsidyPricing?: SubsidyPricing;
    /** Underlying tokens minted to each withdrawal subsidy so it can pay out. */
    subsidyBudget?: bigint;
    /**
     * The SIPA factories that the portal's DepositSubsidy lists, so it sweeps their SIPAs. Defaults to the rollup
     * setup's deposit and registration factories. A suite that deploys SIPAs through other factories must name them
     * here, or list them later with `setSweepGasCeiling`.
     */
    sipaFactories?: Partial<SIPAFactories>;
    /** ETH/USD feed the portal's subsidies price gas against. Defaults to the rollup setup's feed. */
    priceFeed?: EthAddress;
    /**
     * The OperationExecutor whose relays the portal's DepositSubsidy pays. Defaults to none, so the subsidy pays
     * nothing and a sweep through it lives off its fee. The portal's relayer sends its withdrawals through it, or
     * through a new OperationExecutor when it is unset.
     */
    operationExecutor?: EthAddress;
    /**
     * The Aztec Registry that the portal and its TeeRegistry bind to. Defaults to the rollup setup's registry. A
     * migration suite names the Registry that an older rollup shares with this one.
     */
    registry?: EthAddress;
    /** The fee that the portal's plain withdrawal executor takes from each withdrawal. Defaults to no fee. */
    plainWithdrawalExecutorFee?: { fee: bigint; beneficiary: EthAddress };
  } = {}): Promise<Portal> {
    if (versionPortal && existingSigner) {
      throw new Error(
        'A portal deployed into an existing version uses the signer of that version, so it takes no signer.',
      );
    }
    if (versionPortal && registry) {
      throw new Error(
        'A portal deployed into an existing version uses the Registry of that version, so it takes no Registry.',
      );
    }
    const { context } = this.rollupSetup;
    const { logger } = context;
    const { l1Client, rollupVersion } = context.deployL1ContractsValues;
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

    const version = versionPortal
      ? this.versions.get(versionPortal)
      : await this.deployVersion(existingSigner, registry);
    if (!version) {
      throw new Error('The version portal was not deployed by this PortalFactory.');
    }
    const { teeRegistry } = version.l1;
    const portalFactory = version.factory;
    const owner = EthAddress.fromString(l1Client.account.address);
    const portalArgs = {
      underlying: EthAddress.fromString(token.address),
      txAmountCap: TX_AMOUNT_CAP,
      rate,
      globalLimit,
    };

    logger.info('Publishing the L2 OxideTokenContract for the predicted L1 portal');
    const immutables = {
      portal: await portalFactory.predictPortalAddress(portalArgs),
      teeRegistry: teeRegistry.address,
      name: 'OxideToken',
      symbol: 'ATK',
      decimals: 18,
      maxNoteAmount: TX_AMOUNT_CAP,
    };
    const contract = await publishAndLockOxideToken(context.wallet, immutables, deployer);
    logger.info(`OxideTokenContract published at ${contract.address}`);

    const { portal } = await portalFactory.deployPortal(portalArgs, contract.address, {
      waitForReceipt: true,
    });
    logger.info(`Deployed portal: ${portal.address}`);

    const subsidyPriceFeed = priceFeed ?? this.rollupSetup.priceFeed;
    const depositSubsidyAddress = await deployDepositSubsidy(
      l1Client,
      owner,
      portal.address,
      operationExecutor,
      subsidyPriceFeed,
      defaultSweepGasCeilings(sipaFactories ?? this.rollupSetup.sipaFactories),
    );
    const { executor: plainWithdrawalExecutorAddress, withdrawalSubsidy: withdrawalSubsidyAddress } =
      await deployPlainWithdrawalExecutor(
        l1Client,
        portal.address,
        plainWithdrawalExecutorFee.fee,
        plainWithdrawalExecutorFee.beneficiary,
        owner,
        subsidyPriceFeed,
      );
    const stablecoinWithdrawalExecutorAddress = await deployStablecoinWithdrawalExecutor(
      l1Client,
      portal.address,
      plainWithdrawalExecutorFee.fee,
      plainWithdrawalExecutorFee.beneficiary,
      subsidyPriceFeed,
    );
    const operationExecutorAddress = operationExecutor.isZero()
      ? await deployOperationExecutor(l1Client)
      : operationExecutor;
    const stablecoinWithdrawalSubsidyAddress = await deployStablecoinWithdrawalSubsidy(
      l1Client,
      owner,
      stablecoinWithdrawalExecutorAddress,
      operationExecutorAddress,
      subsidyPriceFeed,
    );
    const proverSubsidyAddress = await deployProverSubsidy(l1Client, owner, portal.address);

    if (subsidyPricing) {
      await configureWithdrawalSubsidy(
        l1Client,
        withdrawalSubsidyAddress,
        token,
        subsidyPricing,
        subsidyBudget,
        logger,
      );
      await configureStablecoinWithdrawalSubsidy(
        l1Client,
        stablecoinWithdrawalSubsidyAddress,
        token,
        subsidyPricing,
        subsidyBudget,
        logger,
      );
      await configureProverSubsidy(l1Client, proverSubsidyAddress, token, subsidyPricing, subsidyBudget, logger);
    }

    // Reify the signer with the real portal domain now that we know the portal + l2Token.
    const portalDomain: PortalDomain = {
      l1Portal: portal.address,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Token: contract.address,
      teeRegistry: teeRegistry.address,
      rollupVersion: BigInt(rollupVersion),
    };
    const linkedSigner = version.signer.withPortalLink(portalDomain);

    // The TeeRegistry records the key once, so every later portal of the version reuses its first registration.
    const registrationLeafIndex =
      version.registrationLeafIndex ??
      (await registerTeeSigner({
        teeRegistry,
        rollupSetup: this.rollupSetup,
        attestation: version.attestation,
        signer: linkedSigner,
        logger,
      }));
    const signer = new LocalEnclave(linkedSigner, registrationLeafIndex);

    await this.rollupSetup.startProverForPortal();

    if (mintAmount > 0n) {
      logger.info(`Approving portal to spend ${mintAmount} TestERC20 from the L1 deployer`);
      await l1Client.waitForTransactionReceipt({
        hash: await token.write.approve([portal.address.toString(), mintAmount]),
      });
    }

    const l1Contracts: DeployedPortalL1Contracts = {
      ...version.l1,
      portal,
      depositSubsidyAddress,
      withdrawalSubsidyAddress,
      proverSubsidyAddress,
      plainWithdrawalExecutor: { address: plainWithdrawalExecutorAddress, fee: plainWithdrawalExecutorFee.fee },
      stablecoinWithdrawalExecutor: {
        address: stablecoinWithdrawalExecutorAddress,
        fee: plainWithdrawalExecutorFee.fee,
        asset: EthAddress.fromString(token.address),
        subsidy: stablecoinWithdrawalSubsidyAddress,
      },
      operationExecutorAddress,
      token,
    };
    const portalInstance = new Portal(
      this.rollupSetup,
      l1Contracts,
      contract,
      immutables,
      portalDomain,
      signer,
      deployer,
      version.attestation,
    );
    this._portals.push(portalInstance);
    this.versions.set(portalInstance, { ...version, registrationLeafIndex });
    return portalInstance;
  }

  /** Deploys what every portal of a new version shares, and keeps the TEE key unregistered for its first portal. */
  private async deployVersion(existingSigner?: LocalEnclave, registry?: EthAddress): Promise<PortalVersion> {
    const { context } = this.rollupSetup;
    const { logger } = context;
    const { l1Client, rollupVersion } = context.deployL1ContractsValues;
    const registryAddress = registry ?? context.deployL1ContractsValues.l1ContractAddresses.registryAddress;

    // Build a draft signer first — we only need its keys to mint a fixture pinned to them; the
    // real portal domain isn't known until the portal + L2 contract exist. `withPortalLink`
    // returns a fresh wrapper around the same key material, so no key churn.
    const draftPortalDomain: PortalDomain = {
      l1Portal: EthAddress.ZERO,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Token: AztecAddress.ZERO,
      teeRegistry: EthAddress.ZERO,
      rollupVersion: BigInt(rollupVersion),
    };
    const draftSigner = existingSigner?.signer ?? LocalTeeSigner.random(draftPortalDomain);

    logger.info('Generating the Nitro cert chain the portal (and its peer signers) attest against');
    // Use L1 chain time, not wall clock. The rollup setup warps L1 forward (advanceToNextEpoch on
    // boot, advanceToEpoch in waitForReceiptProven), so wall-clock-based timestamps quickly fall
    // outside TEE_ATTESTATION_MAX_AGE and trip StaleTEEAttestation in TEERegistrationLib.
    const l1Block = await l1Client.getBlock();
    const timestampMillis = Number(l1Block.timestamp) * 1000;
    const chain = generateTestCertChain({ cabundleCount: 1, notBeforeMillis: timestampMillis - 60 * 60 * 1000 });
    const attestation: TeeAttestationChain = { chain, pcr0: LOCAL_DEV_PCR0, timestampMillis };

    logger.info(
      'Deploying L1 contracts (TestCertManager, real NitroValidator, FrozenNotes + FrozenDeposit + UnprocessedDeposit refund verifiers, PortalFactory)',
    );
    const certManagerAddress = await deployTestCertManager(l1Client, chain.rootArgs);
    const nitroValidatorAddress = await deployNitroValidator(l1Client, certManagerAddress);

    const frozenNotesRefundVerifierAddress = await deployFrozenNotesRefundVerifier(l1Client);
    const frozenDepositsRefundVerifierAddress = await deployFrozenDepositsRefundVerifier(l1Client);
    const unprocessedDepositRefundVerifierAddress = await deployUnprocessedDepositRefundVerifier(l1Client);

    const teeRegistry = await deployTeeRegistry(l1Client, {
      pcr0Hash: hashPcr0(LOCAL_DEV_PCR0),
      certManager: certManagerAddress,
      nitroValidator: nitroValidatorAddress,
      registry: registryAddress,
      rollupVersion: BigInt(rollupVersion),
    });
    logger.info(`Deployed TeeRegistry: ${teeRegistry.address}`);

    const portalFactory = await deployPortalFactory(l1Client, {
      owner: EthAddress.fromString(l1Client.account.address),
      teeRegistry: teeRegistry.address,
      registry: registryAddress,
      rollupVersion: BigInt(rollupVersion),
      verifiers: {
        frozenNotes: frozenNotesRefundVerifierAddress,
        frozenDeposits: frozenDepositsRefundVerifierAddress,
        unprocessedDeposit: unprocessedDepositRefundVerifierAddress,
      },
    });
    return {
      l1: {
        certManagerAddress,
        nitroValidatorAddress,
        frozenNotesRefundVerifierAddress,
        frozenDepositsRefundVerifierAddress,
        unprocessedDepositRefundVerifierAddress,
        teeRegistry,
      },
      factory: portalFactory,
      attestation,
      signer: draftSigner,
    };
  }
}
