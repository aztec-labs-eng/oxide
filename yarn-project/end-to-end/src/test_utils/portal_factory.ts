import { AztecAddress } from '@aztec/aztec.js/addresses';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import {
  OxidePortalContract,
  PoolContract,
  TeeRegistryContract,
  TestERC20Abi,
  TestERC20Bytecode,
  WithdrawalSubsidyManagerAbi,
  deployFrozenDepositRefundVerifier,
  deployFrozenNotesRefundVerifier,
  deployNitroValidator,
  deployOxidePortal,
  deployTeeRegistry,
  deployUnprocessedDepositRefundVerifier,
  deployWithdrawalSubsidyManager,
} from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import type { PortalContext, TeeSigner } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { type GetContractReturnType, type Hex, getContract, getContractAddress } from 'viem';

import { deployTestCertManager } from './deploy_test_cert_manager.js';
import { LOCAL_DEV_PCR0, generateTestCertChain } from './gen_test_attestation.js';
import { Portal } from './portal.js';
import { type TeeAttestationChain, registerTeeSigner } from './register_tee_signer.js';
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

export interface SubsidyPricing {
  withdrawalSubsidyStartPriceWei?: bigint;
  refundSubsidyStartPriceWei?: bigint;
  maxSubsidyPerWithdrawal?: bigint;
  maxSubsidyPerRefund?: bigint;
  subsidyPerProverClaim?: bigint;
}

async function configureWithdrawalSubsidyManager(
  l1Client: ExtendedViemWalletClient,
  managerAddress: EthAddress,
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>,
  pricing: SubsidyPricing,
  budget: bigint,
  logger?: Logger,
): Promise<void> {
  const manager = getContract({
    address: managerAddress.toString() as Hex,
    abi: WithdrawalSubsidyManagerAbi,
    client: l1Client,
  });
  const send = async (hash: Promise<Hex>): Promise<void> => {
    await l1Client.waitForTransactionReceipt({ hash: await hash });
  };

  await send(
    manager.write.setPricing([
      {
        withdrawalSubsidyStartPriceWei: pricing.withdrawalSubsidyStartPriceWei ?? 0n,
        refundSubsidyStartPriceWei: pricing.refundSubsidyStartPriceWei ?? 0n,
        maxSubsidyPerWithdrawal: pricing.maxSubsidyPerWithdrawal ?? 0n,
        maxSubsidyPerRefund: pricing.maxSubsidyPerRefund ?? 0n,
        subsidyPerProverClaim: pricing.subsidyPerProverClaim ?? 0n,
      },
    ]),
  );
  logger?.info(`Funding withdrawal subsidy manager ${managerAddress} with ${budget}`);
  await send(token.write.mint([managerAddress.toString(), budget]));
}

export interface DeployedPortalL1Contracts {
  certManagerAddress: EthAddress;
  nitroValidatorAddress: EthAddress;
  /** High-level wrapper around the deployed `TeeRegistry` the portal trusts. */
  teeRegistry: TeeRegistryContract;
  frozenNotesRefundVerifierAddress: EthAddress;
  frozenDepositRefundVerifierAddress: EthAddress;
  unprocessedDepositRefundVerifierAddress: EthAddress;
  /** High-level wrapper around the deployed `OxidePortal`. */
  portal: OxidePortalContract;
  /** High-level wrapper around the deployed `Pool`. Already has the Portal registered. */
  pool: PoolContract;
  withdrawalSubsidyManagerAddress: EthAddress;
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
  /** Receives the portal's FPC funding cut. */
  fpcFunderAddress: EthAddress;
}

/**
 * Produces independent portals on top of a shared `RollupSetup`. Each portal has its own L1 deployments
 * (TestERC20, Refund HonkVerifier, OxidePortal), its own L2 `OxideTokenContract`,
 * and its own TEE signer; portals share the rollup, accounts, wallet, aztecNode, and Pool owned by the
 * `RollupSetup`, unless `deployPortal` is given its own `pool`.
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
   *   1. Deploys the L1 dependencies (TestERC20, real Refund HonkVerifiers, TestCertManager, NitroValidator).
   *   2. Predicts the portal's L1 CREATE address from the deployer nonce, deploys the L2 `OxideTokenContract`
   *      bound to it, then deploys the `TeeRegistry` (allow-listing the local PCR0, mirror = the L2 token) and
   *      the `OxidePortal` bound to both — the portal is immutable from birth, so there is no `initialize`.
   *   3. Constructs a fresh TEE signer, registers it on L1 (`teeRegistry.registerTee`), waits for the L1 -> L2
   *      message to be indexed, and consumes it on L2 (`consume_signer_registration`).
   *   4. Mints `mintAmount` underlying ERC20 to the L1 deployer and approves the portal.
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
    pool: existingPool,
    subsidyPricing,
    subsidyBudget = 0n,
    fpcFundingCut = 0n,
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
     * Pool to register the portal on instead of the suite's shared `rollupSetup.pool`. Required when the
     * portal reuses another portal's token — the Pool binds one portal per token; get a fresh one from
     * `rollupSetup.deployPool()`.
     */
    pool?: PoolContract;
    /**
     * Pricing to write onto the withdrawal subsidy manager. Omitted, the manager is deployed but left
     * unconfigured and unfunded, so it quotes no subsidy and a batch has to live off its tips.
     */
    subsidyPricing?: SubsidyPricing;
    /** Underlying tokens minted to the withdrawal subsidy manager so it can pay out. */
    subsidyBudget?: bigint;
    /** Flat FPC funding cut the portal skims from each deposit and non-frozen withdrawal. */
    fpcFundingCut?: bigint;
  } = {}): Promise<Portal> {
    const { context } = this.rollupSetup;
    const { logger } = context;
    const { l1Client, rollupVersion } = context.deployL1ContractsValues;
    const { registryAddress } = context.deployL1ContractsValues.l1ContractAddresses;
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

    logger.info('Generating the Nitro cert chain the portal (and its peer signers) attest against');
    // Use L1 chain time, not wall clock. The rollup setup warps L1 forward (advanceToNextEpoch on
    // boot, advanceToEpoch in waitForReceiptProven), so wall-clock-based timestamps quickly fall
    // outside TEE_ATTESTATION_MAX_AGE and trip StaleTEEAttestation in TEERegistrationLib.
    const l1Block = await l1Client.getBlock();
    const timestampMillis = Number(l1Block.timestamp) * 1000;
    const chain = generateTestCertChain({ cabundleCount: 1, notBeforeMillis: timestampMillis - 60 * 60 * 1000 });
    const attestation: TeeAttestationChain = { chain, pcr0: LOCAL_DEV_PCR0, timestampMillis };

    logger.info(
      'Deploying L1 contracts (TestCertManager, real NitroValidator, FrozenNotes + FrozenDeposit + UnprocessedDeposit refund verifiers, OxidePortal)',
    );
    const certManagerAddress = await deployTestCertManager(l1Client, chain.rootArgs);
    const nitroValidatorAddress = await deployNitroValidator(l1Client, certManagerAddress);

    const frozenNotesRefundVerifierAddress = await deployFrozenNotesRefundVerifier(l1Client);
    const frozenDepositRefundVerifierAddress = await deployFrozenDepositRefundVerifier(l1Client);
    const unprocessedDepositRefundVerifierAddress = await deployUnprocessedDepositRefundVerifier(l1Client);

    const owner = EthAddress.fromString(l1Client.account.address);
    const pool = existingPool ?? this.rollupSetup.pool;
    // A plain EOA stands in for the FPCFunder contract; tests only observe its underlying balance.
    const fpcFunderAddress = EthAddress.random();

    // The portal and the L2 token are born pointing at each other, so one address must be known
    // before its contract exists. The L2 side is deployed against the portal's *predicted* L1
    // CREATE address: the TeeRegistry deploy consumes the next nonce and the portal the one after.
    const deployerNonce = await l1Client.getTransactionCount({ address: l1Client.account.address });
    const predictedPortal = EthAddress.fromString(
      getContractAddress({ from: l1Client.account.address, nonce: BigInt(deployerNonce) + 1n }),
    );

    logger.info(`Deploying L2 OxideTokenContract bound to the predicted portal ${predictedPortal}`);
    const { contract } = await OxideTokenContract.deploy(context.wallet, predictedPortal, 'OxideToken', 'ATK', 18).send(
      { from: deployer },
    );
    logger.info(`OxideTokenContract deployed at ${contract.address}`);

    const teeRegistry = await deployTeeRegistry(l1Client, {
      pcr0Hashes: [hashPcr0(LOCAL_DEV_PCR0)],
      certManager: certManagerAddress,
      nitroValidator: nitroValidatorAddress,
      registry: registryAddress,
      rollupVersion: BigInt(rollupVersion),
      l2Mirror: contract.address,
    });
    logger.info(`Deployed TeeRegistry: ${teeRegistry.address}`);

    const portal = await deployOxidePortal(l1Client, {
      fpcFunder: fpcFunderAddress,
      fpcFundingCut,
      teeRegistry: teeRegistry.address,
      l2Token: contract.address.toField(),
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
    if (!portal.address.equals(predictedPortal)) {
      throw new Error(
        `portal deployed at ${portal.address} but the L2 token was bound to the predicted ${predictedPortal} — ` +
          'an extra L1 tx from the deployer landed between the prediction and the deploy.',
      );
    }
    logger.info(`Deployed portal: ${portal.address}`);

    const withdrawalSubsidyManagerAddress = await deployWithdrawalSubsidyManager(
      l1Client,
      owner,
      portal.address,
      this.rollupSetup.priceFeed,
    );

    if (subsidyPricing) {
      await configureWithdrawalSubsidyManager(
        l1Client,
        withdrawalSubsidyManagerAddress,
        token,
        subsidyPricing,
        subsidyBudget,
        logger,
      );
    }

    await pool.registerPortal(portal.address, { waitForReceipt: true });
    logger.info(`Registered portal ${portal.address} on pool ${pool.address}`);

    await this.rollupSetup.startProverForPortal(portal);

    // Reify the signer with the real portal context now that we know the portal + l2Portal.
    const portalContext: PortalContext = {
      l1Portal: portal.address,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Portal: contract.address,
      rollupVersion: BigInt(rollupVersion),
    };
    const signer = draftSigner instanceof LocalTeeSigner ? draftSigner.withPortalContext(portalContext) : draftSigner;

    await registerTeeSigner({
      teeRegistry,
      l2Token: contract,
      rollupSetup: this.rollupSetup,
      deployer,
      attestation,
      signer,
      logger,
    });

    if (mintAmount > 0n) {
      logger.info(`Approving portal to spend ${mintAmount} TestERC20 from the L1 deployer`);
      await l1Client.waitForTransactionReceipt({
        hash: await token.write.approve([portal.address.toString(), mintAmount]),
      });
    }

    const l1Contracts: DeployedPortalL1Contracts = {
      certManagerAddress,
      nitroValidatorAddress,
      teeRegistry,
      frozenNotesRefundVerifierAddress,
      frozenDepositRefundVerifierAddress,
      unprocessedDepositRefundVerifierAddress,
      portal,
      pool,
      withdrawalSubsidyManagerAddress,
      token,
      fpcFunderAddress,
    };
    const portalInstance = new Portal(
      this.rollupSetup,
      l1Contracts,
      contract,
      portalContext,
      signer,
      deployer,
      attestation,
    );
    this._portals.push(portalInstance);
    return portalInstance;
  }
}
