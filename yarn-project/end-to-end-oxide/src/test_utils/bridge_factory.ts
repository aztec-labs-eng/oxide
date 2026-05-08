import { Fr } from '@aztec/aztec.js/fields';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import { type UserData, computeAttestationUserData } from '@oxide/tee-registration/user_data.js';
import { LocalTeeSigner } from '@oxide/tee/signer.js';
import { type BridgeContext, type TeeSigner } from '@oxide/tee/types.js';

import { type GetContractReturnType, type Hex, getContract, keccak256, parseEventLogs } from 'viem';

import { AssertedTokenContractContract } from '../../artifacts/AssertedTokenContract.js';
import {
  EscapeDoorVerifierAbi,
  EscapeDoorVerifierBytecode,
  MockCertManagerAbi,
  MockCertManagerBytecode,
  MockNitroValidatorAbi,
  MockNitroValidatorBytecode,
  MockPredicateAbi,
  MockPredicateBytecode,
  TEEPortalAbi,
  TEEPortalBytecode,
  TEEPortalEventsAbi,
  TestERC20Abi,
  TestERC20Bytecode,
} from '../../artifacts/l1_artifacts.js';
import { Bridge } from './bridge.js';
import type { RollupSetup } from './rollup_setup.js';

/**
 * Deploys the TestERC20 used as the bridge's underlying L1 asset and mints `mintAmount` to `recipient`.
 * Skips the mint step when `mintAmount` is 0n. The caller is responsible for any subsequent `approve`
 * once the spender (typically the TEEPortal) has been deployed.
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

export interface DeployedBridgeL1Contracts {
  predicateAddress: EthAddress;
  certManagerAddress: EthAddress;
  nitroValidatorAddress: EthAddress;
  escapeDoorVerifierAddress: EthAddress;
  /** Pre-built viem handles so callers don't have to wire `getContract` themselves. */
  portal: GetContractReturnType<typeof TEEPortalAbi, ExtendedViemWalletClient>;
  nitroValidator: GetContractReturnType<typeof MockNitroValidatorAbi, ExtendedViemWalletClient>;
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
}

/**
 * Deploys MockPredicate, the real escape-door HonkVerifier, and TEEPortal against a pre-deployed token and wires the
 * verifier into TEEPortal's `forcedExitVerifier` slot.
 * Does NOT initialise the portal (callers do that once they have the L2 bridge address) and does NOT
 * register a TEE.
 */
interface RollupAddresses {
  inboxAddress: EthAddress;
  outboxAddress: EthAddress;
  rollupAddress: EthAddress;
  registryAddress: EthAddress;
}

async function deployBridgeL1Contracts(
  l1Client: ExtendedViemWalletClient,
  /** Pre-deployed underlying ERC20 the portal will lock/unlock. */
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>,
  /** Aztec rollup wiring forwarded into the TEEPortal constructor. */
  rollupAddresses: RollupAddresses,
  rollupVersion: number | bigint,
  /** Caps configuration. Tests typically disable caps by setting `rate: 0n` and large limits. */
  rate: bigint,
  globalLimit: bigint,
  txLimit: bigint,
  logger?: Logger,
): Promise<DeployedBridgeL1Contracts> {
  logger?.info('Deploying L1 contracts (MockPredicate, real EscapeDoor HonkVerifier, TEEPortal)');
  const { address: certManagerAddress } = await deployL1Contract(l1Client, MockCertManagerAbi, MockCertManagerBytecode);
  const { address: nitroValidatorAddress } = await deployL1Contract(
    l1Client,
    MockNitroValidatorAbi,
    MockNitroValidatorBytecode,
  );
  const { address: predicateAddress } = await deployL1Contract(l1Client, MockPredicateAbi, MockPredicateBytecode, [
    true,
  ]);
  // Real escape-door verifier (HonkVerifier specialised for the asserted_token_escape_door circuit).
  // Wired into the `forcedExitVerifier` slot because the L1 portal calls that verifier from
  // `withdrawFrozenNotes`.
  const { address: escapeDoorVerifierAddress } = await deployL1Contract(
    l1Client,
    EscapeDoorVerifierAbi,
    EscapeDoorVerifierBytecode,
  );
  const { address: portalAddress } = await deployL1Contract(l1Client, TEEPortalAbi, TEEPortalBytecode, [
    l1Client.account.address,
    certManagerAddress.toString(),
    nitroValidatorAddress.toString(),
    predicateAddress.toString(),
    token.address.toString(),
    rollupAddresses.inboxAddress.toString(),
    rollupAddresses.outboxAddress.toString(),
    rollupAddresses.rollupAddress.toString(),
    rollupAddresses.registryAddress.toString(),
    escapeDoorVerifierAddress.toString(),
    BigInt(rollupVersion),
    rate,
    globalLimit,
    txLimit,
  ]);
  logger?.info(
    `Deployed predicate=${predicateAddress} ` +
      `escapeDoorVerifier=${escapeDoorVerifierAddress} portal=${portalAddress}`,
  );

  const portal = getContract({
    address: portalAddress.toString() as Hex,
    abi: TEEPortalAbi,
    client: l1Client,
  });
  const nitroValidator = getContract({
    address: nitroValidatorAddress.toString() as Hex,
    abi: MockNitroValidatorAbi,
    client: l1Client,
  });

  return {
    predicateAddress,
    certManagerAddress,
    nitroValidatorAddress,
    escapeDoorVerifierAddress,
    portal,
    nitroValidator,
    token,
  };
}

/**
 * Produces independent bridges on top of a shared `RollupSetup`. Each bridge has its own L1 deployments
 * (TestERC20, MockPredicate, EscapeDoor HonkVerifier, TEEPortal), its own L2 `AssertedTokenContract`,
 * and its own TEE signer; bridges share the rollup, accounts, wallet, and aztecNode owned by the
 * `RollupSetup`.
 *
 * Lifecycle:
 *   const rollupSetup = await RollupSetup.create();
 *   const factory     = new BridgeFactory(rollupSetup);
 *   const bridge      = await factory.deployBridge({ rate, globalLimit, txLimit, mintAmount });
 *   // ... test body ...
 *   await rollupSetup.teardown();
 */
export class BridgeFactory {
  private readonly _bridges: Bridge[] = [];

  constructor(
    public readonly rollupSetup: RollupSetup,
    private readonly defaultBridgeOpts = {
      rate: 0n,
      globalLimit: 10n ** 27n,
      txLimit: 10n ** 27n,
    },
  ) {}

  /** Every bridge `deployBridge` has produced so far, in deployment order. */
  get bridges(): readonly Bridge[] {
    return this._bridges;
  }

  /**
   * Deploys a fresh, fully-initialised bridge against the shared environment:
   *   1. Deploys L1 bridge contracts (TestERC20, MockPredicate, real EscapeDoor HonkVerifier, TEEPortal).
   *   2. Deploys the L2 `AssertedTokenContract` bound to the freshly-deployed portal.
   *   3. Calls `portal.initialize` with the L2 bridge address.
   *   4. Constructs a fresh TEE signer, registers it on L1 (`portal.registerTee`), waits for the L1 -> L2
   *      message to be indexed, and consumes it on L2 (`consume_signer_registration`).
   *   5. Mints `mintAmount` underlying ERC20 to the L1 deployer and approves the portal.
   *
   * After this returns the test can call `bridge.deposit(...)` straight away. The returned `Bridge` is
   * also appended to `factory.bridges`.
   */
  async deployBridge({
    deployerIndex = 0,
    rate = this.defaultBridgeOpts.rate,
    globalLimit = this.defaultBridgeOpts.globalLimit,
    txLimit = this.defaultBridgeOpts.txLimit,
    mintAmount = 0n,
    token: existingToken,
    signer: existingSigner,
  }: {
    /** Index in the upstream `accounts[]` of the L2 account that deploys the bridge contract. Defaults to 0. */
    deployerIndex?: number;
    /** Caps configuration. Tests typically disable caps by setting `rate: 0n` and large limits. */
    rate?: bigint;
    globalLimit?: bigint;
    txLimit?: bigint;
    /** Amount of underlying ERC20 minted to the L1 deployer + approved for the portal. */
    mintAmount?: bigint;
    /**
     * Optionally reuse an already-deployed underlying ERC20 (e.g. another bridge's `bridge.token`)
     * instead of deploying a fresh one. When set, `mintAmount` mints from the shared token rather
     * than deploying. Used to validate per-bridge proof binding when only the L2 contract differs.
     */
    token?: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
    /**
     * Optionally reuse an existing TEE signer (e.g. another bridge's `bridge.signer`). The new bridge
     * registers the *same* `(ethAddress, grumpkin pubkey)` on its portal, so a forced-exit proof's
     * TEE signature is recognised across bridges — letting tests isolate proof-verifier rejection
     * from `UnregisteredTee` rejection in cross-bridge replay scenarios.
     */
    signer?: TeeSigner;
  } = {}): Promise<Bridge> {
    const { context } = this.rollupSetup;
    const { logger } = context;
    const { l1Client, rollupVersion } = context.deployL1ContractsValues;
    const { inboxAddress, outboxAddress, registryAddress, rollupAddress } =
      context.deployL1ContractsValues.l1ContractAddresses;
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

    const l1Contracts = await deployBridgeL1Contracts(
      l1Client,
      token,
      { inboxAddress, outboxAddress, rollupAddress, registryAddress },
      rollupVersion,
      rate,
      globalLimit,
      txLimit,
      logger,
    );
    const { portal } = l1Contracts;
    const portalAddress = EthAddress.fromString(portal.address);

    logger.info('Deploying L2 AssertedTokenContract bound to the L1 portal');
    const { contract } = await AssertedTokenContractContract.deploy(context.wallet, portalAddress).send({
      from: deployer,
    });
    logger.info(`AssertedTokenContract deployed at ${contract.address}`);

    logger.info('Initializing portal with the L2 bridge address');
    const bridgeBytes32 = contract.address.toField().toBuffer();
    await l1Client.waitForTransactionReceipt({
      hash: await portal.write.initialize([`0x${bridgeBytes32.toString('hex')}` as Hex]),
    });

    const bridgeContext: BridgeContext = {
      l1Portal: portalAddress,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Bridge: contract.address,
      rollupVersion: BigInt(rollupVersion),
    };

    const signer = existingSigner
      ? existingSigner.withBridgeContext(bridgeContext)
      : await LocalTeeSigner.random(bridgeContext);

    logger.info('Registering TEE on L1 portal via mocked Nitro attestation');
    const pcr0 =
      '0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30' as Hex;
    const userData: UserData = {
      publicKeyX: signer.publicKey.x,
      publicKeyY: signer.publicKey.y,
      ethAddress: signer.ethAddress,
      encryptionPublicKey: Buffer32.ZERO,
    };
    const userDataHash = computeAttestationUserData(userData);

    // Mock attestation layout: 48-byte PCR0 || 32-byte SHA-256 user_data digest.
    const attestationTbs = `${pcr0}${userDataHash.toString('hex')}` as Hex;

    await l1Client.waitForTransactionReceipt({
      hash: await portal.write.setApprovedTeePcr0([keccak256(pcr0), true]),
    });
    const latestL1Block = await l1Client.getBlock();
    await l1Client.waitForTransactionReceipt({
      hash: await l1Contracts.nitroValidator.write.setRegistrationPtrs([latestL1Block.timestamp * 1000n, 0n, 48n]),
    });
    const registerTeeReceipt = await l1Client.waitForTransactionReceipt({
      hash: await portal.write.registerTee([
        attestationTbs,
        '0x',
        userData.publicKeyX.toString(),
        userData.publicKeyY.toString(),
        userData.ethAddress.toString(),
        userData.encryptionPublicKey.toString(),
      ]),
    });

    const teeAddedEvent = parseEventLogs({
      abi: TEEPortalEventsAbi,
      eventName: 'TeeAdded',
      logs: registerTeeReceipt.logs,
    }).find(e => e.address.toLowerCase() === portalAddress.toString().toLowerCase());
    if (!teeAddedEvent) {
      throw new Error('Could not locate TeeAdded event in L1 receipt');
    }
    const registrationMessageKey = Fr.fromHexString(teeAddedEvent.args.key);
    const registrationLeafIndex = teeAddedEvent.args.index;

    logger.info('Advancing L2 so the registration message is indexed and consumable');
    await this.rollupSetup.makeInboxMessageConsumable(registrationMessageKey);

    logger.info('Consuming registration message on L2');
    await contract.methods
      .consume_signer_registration(
        signer.ethAddress,
        signer.publicKey.x,
        signer.publicKey.y,
        new Fr(registrationLeafIndex),
      )
      .send({ from: deployer });

    if (mintAmount > 0n) {
      logger.info(`Approving portal to spend ${mintAmount} TestERC20 from the L1 deployer`);
      await l1Client.waitForTransactionReceipt({
        hash: await token.write.approve([portalAddress.toString(), mintAmount]),
      });
    }

    const bridge = new Bridge(this.rollupSetup, l1Contracts, contract, bridgeContext, signer, deployer);
    this._bridges.push(bridge);
    return bridge;
  }
}
