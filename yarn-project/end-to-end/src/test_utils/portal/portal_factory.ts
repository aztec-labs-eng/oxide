import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';

import {
  OxidePortalContract,
  type PortalFactoryContract,
  type TeeRegistryContract,
  TestERC20Abi,
  TestERC20Bytecode,
  deployFrozenDepositsRefundVerifier,
  deployFrozenNotesRefundVerifier,
  deployNitroValidator,
  deployPortalFactory,
  deployProverSubsidy,
  deployTeeRegistry,
  deployUnprocessedDepositRefundVerifier,
  deployVerifiedPortalFactory,
} from '@oxide/l1-contracts';
import { publishAndLockOxideToken } from '@oxide/oxide-client/token.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import type { RollupRoot } from '../rollup/rollup_setup.js';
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

export interface DeployedPortalL1Contracts {
  certManagerAddress: EthAddress;
  nitroValidatorAddress: EthAddress;
  frozenNotesRefundVerifierAddress: EthAddress;
  frozenDepositsRefundVerifierAddress: EthAddress;
  unprocessedDepositRefundVerifierAddress: EthAddress;
  /** High-level wrapper around the deployed `OxidePortal`. */
  portal: OxidePortalContract;
  teeRegistry: TeeRegistryContract;
  proverSubsidyAddress: EthAddress;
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
    public readonly rollupSetup: RollupRoot,
    private readonly defaultPortalOpts = {
      rate: 0n,
      globalLimit: 10n ** 27n,
    },
  ) {}

  /** Every portal that `deployPortal` and `deployVerifiedPortal` have produced so far, in deployment order. */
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
    registry,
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
     * The Aztec Registry that the portal and its TeeRegistry bind to. Defaults to the rollup setup's registry. A
     * migration suite names the Registry that an older rollup shares with this one.
     */
    registry?: EthAddress;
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
    const { l1Client } = context.deployL1ContractsValues;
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
    const portalArgs = {
      underlying: EthAddress.fromString(token.address),
      txAmountCap: TX_AMOUNT_CAP,
      rate,
      globalLimit,
    };
    return this.deployIntoVersion(version, version.factory, portalArgs, token, mintAmount, deployer, {
      name: 'OxideToken',
      symbol: 'ATK',
    });
  }

  /**
   * Deploys a verified portal into the version of `base`, through a new `VerifiedPortalFactory` of that version. The
   * portal uses the underlying token of `base`, and accepts only the authorizations that `depositAuth` sends.
   */
  async deployVerifiedPortal(
    base: Portal,
    { depositAuth, owner }: { depositAuth: AztecAddress; owner: AztecAddress },
  ): Promise<Portal> {
    const version = this.versions.get(base);
    if (!version) {
      throw new Error('The base portal was not deployed by this PortalFactory.');
    }
    const { l1Client, rollupVersion, l1ContractAddresses } = this.rollupSetup.context.deployL1ContractsValues;
    const portalFactory = await deployVerifiedPortalFactory(l1Client, {
      owner: EthAddress.fromString(l1Client.account.address),
      teeRegistry: version.l1.teeRegistry.address,
      registry: l1ContractAddresses.registryAddress,
      rollupVersion: BigInt(rollupVersion),
      verifiers: {
        frozenNotes: version.l1.frozenNotesRefundVerifierAddress,
        frozenDeposits: version.l1.frozenDepositsRefundVerifierAddress,
        unprocessedDeposit: version.l1.unprocessedDepositRefundVerifierAddress,
      },
    });
    const portalArgs = {
      underlying: EthAddress.fromString(base.token.address),
      txAmountCap: TX_AMOUNT_CAP,
      depositAuth,
    };
    return this.deployIntoVersion(version, portalFactory, portalArgs, base.token, 0n, owner, {
      name: 'VerifiedOxideToken',
      symbol: 'VATK',
    });
  }

  /**
   * Publishes the L2 token for the portal address that `portalFactory` predicts, deploys the portal into `version`,
   * links the TEE signer of the version to the portal, and approves the portal to spend `mintAmount` of `token`.
   */
  private async deployIntoVersion<Args>(
    version: PortalVersion,
    portalFactory: {
      predictPortalAddress(args: Args): Promise<EthAddress>;
      deployPortal(
        args: Args,
        l2Token: AztecAddress,
        options: { waitForReceipt: true },
      ): Promise<{ portal: OxidePortalContract }>;
    },
    portalArgs: Args,
    token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>,
    mintAmount: bigint,
    deployer: AztecAddress,
    { name, symbol }: { name: string; symbol: string },
  ): Promise<Portal> {
    const { context } = this.rollupSetup;
    const { logger } = context;
    const { l1Client, rollupVersion } = context.deployL1ContractsValues;
    const { teeRegistry } = version.l1;
    const owner = EthAddress.fromString(l1Client.account.address);

    logger.info(`Publishing the L2 ${name} for the predicted L1 portal`);
    const immutables = {
      portal: await portalFactory.predictPortalAddress(portalArgs),
      teeRegistry: teeRegistry.address,
      name,
      symbol,
      decimals: 18,
      maxNoteAmount: TX_AMOUNT_CAP,
    };
    const contract = await publishAndLockOxideToken(context.wallet, immutables, deployer);
    logger.info(`${name} published at ${contract.address}`);

    const { portal } = await portalFactory.deployPortal(portalArgs, contract.address, { waitForReceipt: true });
    logger.info(`Deployed portal: ${portal.address}`);

    const proverSubsidyAddress = await deployProverSubsidy(l1Client, owner, portal.address);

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
      proverSubsidyAddress,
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
