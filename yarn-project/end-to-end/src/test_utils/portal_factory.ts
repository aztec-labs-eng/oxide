import { AztecAddress } from '@aztec/aztec.js/addresses';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import * as subsidyGasModel from '@oxide/atlatl-oxide/oxide_subsidy_gas_model.js';
import {
  MockV3AggregatorAbi,
  MockV3AggregatorBytecode,
  OxidePortalContract,
  PoolContract,
  TestERC20Abi,
  TestERC20Bytecode,
  WithdrawalSubsidyManagerAbi,
  deployFrozenDepositRefundVerifier,
  deployFrozenNotesRefundVerifier,
  deployNitroValidator,
  deployOxidePortal,
  deployUnprocessedDepositRefundVerifier,
  deployWithdrawalSubsidyManager,
} from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { PROCESSOR_SELECTORS, PROVER_SELECTORS } from '@oxide/oxide-client/selectors.js';
import type { PortalContext, TeeSigner } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { deployTestCertManager } from './deploy_test_cert_manager.js';
import { LOCAL_DEV_PCR0, generateTestCertChain } from './gen_test_attestation.js';
import { Portal } from './portal.js';
import { type TeeAttestationChain, registerTeeSigner } from './register_tee_signer.js';
import type { RollupSetup } from './rollup_setup.js';

const PRICE_FEED_DECIMALS = 8;
const DEFAULT_ETH_USD_FEED_ANSWER = 2500n * 10n ** BigInt(PRICE_FEED_DECIMALS);

/** Deploys the TestERC20 used as a portal's underlying L1 asset. The caller does its own `approve`. */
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
 * Configure a freshly-deployed `WithdrawalSubsidyManager` to pay a fixed per-op profit, loading the same
 * measured gas model the real deploy uses so its quote tracks the actual tx. With a non-zero
 * `gasPriceCeilingWei` the subsidy reimburses gas on top of `fixedProfitToken`; left at 0 the gas term drops
 * out and the subsidy is `fixedProfitToken − tip`.
 */
async function configureWithdrawalSubsidyManager(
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
    abi: WithdrawalSubsidyManagerAbi,
    client: l1Client,
  });
  const send = async (hash: Promise<Hex>): Promise<void> => {
    await l1Client.waitForTransactionReceipt({ hash: await hash });
  };
  const gm = subsidyGasModel as unknown as Record<string, bigint>;

  const perSelectorGasModel = ([selector, suffix]: readonly [Hex, string]) => ({
    selector,
    baseGas: gm[`opGas_${suffix}`],
  });
  await send(
    manager.write.setGasModels([
      {
        gasModel: {
          processor: {
            batchBaseGas: subsidyGasModel.processorBatchBaseGas,
            perItemGas: subsidyGasModel.processorPerItemGas,
          },
          prover: { batchBaseGas: subsidyGasModel.proverBatchBaseGas, perItemGas: subsidyGasModel.proverPerItemGas },
        },
        processor: PROCESSOR_SELECTORS.map(perSelectorGasModel),
        prover: PROVER_SELECTORS.map(perSelectorGasModel),
      },
    ]),
  );

  const opConfig = { fixedProfitToken, maxSubsidyToken, minTipToken: fixedProfitToken };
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
  logger?.info(`Funding withdrawal subsidy manager ${managerAddress} with ${subsidyBudget}`);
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
  withdrawalSubsidyManagerAddress: EthAddress;
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
}

/**
 * Produces independent portals on top of a shared `RollupSetup`. Each portal has its own L1 deployments
 * (TestERC20, refund HonkVerifiers, OxidePortal), its own L2 `OxideTokenContract`, and its own TEE signer;
 * portals share the rollup, accounts, wallet, aztecNode, and Pool owned by the `RollupSetup`, unless
 * `deployPortal` is given its own `pool`.
 */
export class PortalFactory {
  constructor(
    public readonly rollupSetup: RollupSetup,
    private readonly defaultPortalOpts = {
      rate: 0n,
      globalLimit: 10n ** 27n,
    },
  ) {}

  /** Deploys a fresh portal with its TEE signer registered on L1 and consumed on L2, ready for `deposit`. */
  async deployPortal({
    deployerIndex = 0,
    rate = this.defaultPortalOpts.rate,
    globalLimit = this.defaultPortalOpts.globalLimit,
    mintAmount = 0n,
    token: existingToken,
    signer: existingSigner,
    pool: existingPool,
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
    /** Reuse an already-deployed underlying ERC20 instead of deploying a fresh one. */
    token?: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
    /**
     * Reuse an existing TEE signer, so the same keys end up registered on both portals. Lets cross-portal
     * replay tests isolate proof-verifier rejection from `UnregisteredTEE` rejection.
     */
    signer?: TeeSigner;
    /**
     * Pool to register the portal on instead of the suite's shared `rollupSetup.pool`. Required when the
     * portal reuses another portal's token — the Pool binds one portal per token; get a fresh one from
     * `rollupSetup.deployPool()`.
     */
    pool?: PoolContract;
    /** The withdrawal subsidy manager's per-op profit target. Left at 0 the manager quotes no subsidy. */
    fixedProfitToken?: bigint;
    /** The per-op subsidy cap. Ignored unless `fixedProfitToken > 0`. */
    maxSubsidyToken?: bigint;
    /** Underlying tokens minted to the withdrawal subsidy manager so it can pay out. */
    subsidyBudget?: bigint;
    /** Gas-price ceiling. > 0 turns on gas-cost reimbursement in the subsidy. */
    gasPriceCeilingWei?: bigint;
    /** Token-per-ETH rate for pricing gas. Ignored when the ceiling is 0. */
    tokenWeiPerEth?: bigint;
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

    // `LocalTeeSigner.random` needs a portal context, but the portal + L2 contract don't exist yet. Mint the
    // keys against a placeholder context and rebind them below via `withPortalContext`, which keeps the keys.
    const draftPortalContext: PortalContext = {
      l1Portal: EthAddress.ZERO,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Portal: AztecAddress.ZERO,
      rollupVersion: BigInt(rollupVersion),
    };
    const draftSigner = existingSigner ?? LocalTeeSigner.random(draftPortalContext);

    logger.info('Generating the Nitro cert chain the portal (and its peer signers) attest against');
    // Use L1 chain time, not wall clock. `RollupSetup` warps L1 forward, so wall-clock timestamps quickly
    // fall outside TEE_ATTESTATION_MAX_AGE and trip StaleTEEAttestation in TEERegistrationLib.
    const l1Block = await l1Client.getBlock();
    const timestampMillis = Number(l1Block.timestamp) * 1000;
    const chain = generateTestCertChain({ cabundleCount: 1, notBeforeMillis: timestampMillis - 60 * 60 * 1000 });
    const attestation: TeeAttestationChain = { chain, pcr0: LOCAL_DEV_PCR0, timestampMillis };

    logger.info('Deploying L1 contracts (TestCertManager, NitroValidator, refund verifiers, OxidePortal)');
    const certManagerAddress = await deployTestCertManager(l1Client, chain.rootArgs);
    const nitroValidatorAddress = await deployNitroValidator(l1Client, certManagerAddress);

    const frozenNotesRefundVerifierAddress = await deployFrozenNotesRefundVerifier(l1Client);
    const frozenDepositRefundVerifierAddress = await deployFrozenDepositRefundVerifier(l1Client);
    const unprocessedDepositRefundVerifierAddress = await deployUnprocessedDepositRefundVerifier(l1Client);

    const owner = EthAddress.fromString(l1Client.account.address);
    const pool = existingPool ?? this.rollupSetup.pool;
    const portal = await deployOxidePortal(l1Client, {
      owner,
      pool: pool.address,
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

    // The manager derives its ETH→token rate from this ETH/USD feed, so scale the requested `tokenWeiPerEth`
    // (18-dp token) down to the feed's decimals. The rate only matters when the gas leg is on.
    const feedAnswer = tokenWeiPerEth > 0n ? tokenWeiPerEth / 10n ** 10n : DEFAULT_ETH_USD_FEED_ANSWER;
    const { address: priceFeed } = await deployL1Contract(l1Client, MockV3AggregatorAbi, MockV3AggregatorBytecode, [
      PRICE_FEED_DECIMALS,
      feedAnswer,
    ]);

    const withdrawalSubsidyManagerAddress = await deployWithdrawalSubsidyManager(
      l1Client,
      owner,
      portal.address,
      priceFeed,
    );

    if (fixedProfitToken > 0n) {
      await configureWithdrawalSubsidyManager(l1Client, withdrawalSubsidyManagerAddress, token, {
        fixedProfitToken,
        maxSubsidyToken,
        subsidyBudget,
        gasPriceCeilingWei,
        logger,
      });
    }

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

    await registerTeeSigner({
      portal,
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
      frozenNotesRefundVerifierAddress,
      frozenDepositRefundVerifierAddress,
      unprocessedDepositRefundVerifierAddress,
      portal,
      pool,
      withdrawalSubsidyManagerAddress,
      token,
    };
    return new Portal(this.rollupSetup, l1Contracts, contract, portalContext, signer, deployer, attestation);
  }
}
