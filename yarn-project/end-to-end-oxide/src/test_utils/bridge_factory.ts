import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import {
  TEEPortalContract,
  deployFrozenMessageEscapeDoorVerifier,
  deployFrozenNotesEscapeDoorVerifier,
  deployMockPredicate,
  deployNitroValidator,
  deployTeePortal,
  deployTestCertManager,
  deployUnprocessedMessageEscapeDoorVerifier,
} from '@oxide/l1-contracts';
import { type BridgeContext, type TeeSigner, splitSecpCoord } from '@oxide/oxide-lib/types.js';
import { decodeAttestationTbs } from '@oxide/tee-attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/tee-attestation/cabundle.js';
import { generateTestAttestation } from '@oxide/tee-attestation/fixtures/gen_test_attestation.js';
import { hashPcr0 } from '@oxide/tee-attestation/pcr0.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { AssertedTokenContract } from '../../artifacts/AssertedToken.js';
import { TestERC20Abi, TestERC20Bytecode } from '../../artifacts/l1_artifacts.js';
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
  frozenNotesEscapeDoorVerifierAddress: EthAddress;
  frozenMessageEscapeDoorVerifierAddress: EthAddress;
  unprocessedMessageEscapeDoorVerifierAddress: EthAddress;
  /** High-level wrapper around the deployed `TEEPortal`. */
  portal: TEEPortalContract;
  token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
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
     * from `UnregisteredTEE` rejection in cross-bridge replay scenarios.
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

    // Build a draft signer first — we only need its keys to mint a fixture pinned to them; the
    // real bridge context isn't known until the portal + L2 contract exist. `withBridgeContext`
    // returns a fresh wrapper around the same key material, so no key churn.
    const draftBridgeContext: BridgeContext = {
      l1Portal: EthAddress.ZERO,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Bridge: AztecAddress.ZERO,
      rollupVersion: BigInt(rollupVersion),
    };
    const draftSigner = existingSigner ?? LocalTeeSigner.random(draftBridgeContext);

    logger.info('Generating Nitro attestation fixture pinned to the TEE signer keys');
    // Use L1 chain time, not wall clock. The rollup setup warps L1 forward (advanceToNextEpoch on
    // boot, advanceToEpoch in waitForReceiptProven), so wall-clock-based timestamps quickly fall
    // outside TEE_ATTESTATION_MAX_AGE and trip StaleTEEAttestation in TEERegistrationLib.
    const l1Block = await l1Client.getBlock();
    const fixture = generateTestAttestation({
      pubKeyX: draftSigner.publicKey.x,
      pubKeyY: draftSigner.publicKey.y,
      x25519PubKey: draftSigner.encryptionPublicKey,
      timestampMillis: Number(l1Block.timestamp) * 1000,
      cabundleCount: 1,
    });
    const pcr0 = fixture.summary.pcr0;

    logger.info(
      'Deploying L1 contracts (TestCertManager, real NitroValidator, MockPredicate, FrozenNotes + FrozenMessage + UnprocessedMessage escape-door verifiers, TEEPortal)',
    );
    const certManagerAddress = await deployTestCertManager(l1Client, fixture.rootArgs);
    const nitroValidatorAddress = await deployNitroValidator(l1Client, certManagerAddress);
    const predicateAddress = await deployMockPredicate(l1Client, true);
    // Real escape-door HonkVerifiers, one per circuit. The portal calls
    // `frozenNotesEscapeDoorVerifier` from `withdrawFrozenNotes`, `frozenMessageEscapeDoorVerifier`
    // from `withdrawFrozenMessage`, and `unprocessedMessageEscapeDoorVerifier` from
    // `withdrawUnprocessedMessage`.
    const frozenNotesEscapeDoorVerifierAddress = await deployFrozenNotesEscapeDoorVerifier(l1Client);
    const frozenMessageEscapeDoorVerifierAddress = await deployFrozenMessageEscapeDoorVerifier(l1Client);
    const unprocessedMessageEscapeDoorVerifierAddress = await deployUnprocessedMessageEscapeDoorVerifier(l1Client);
    const portal = await deployTeePortal(l1Client, {
      owner: EthAddress.fromString(l1Client.account.address),
      certManager: certManagerAddress,
      nitroValidator: nitroValidatorAddress,
      predicate: predicateAddress,
      underlying: EthAddress.fromString(token.address),
      aztec: {
        inbox: inboxAddress,
        outbox: outboxAddress,
        rollup: rollupAddress,
        registry: registryAddress,
        frozenNotesEscapeDoorVerifier: frozenNotesEscapeDoorVerifierAddress,
        frozenMessageEscapeDoorVerifier: frozenMessageEscapeDoorVerifierAddress,
        unprocessedMessageEscapeDoorVerifier: unprocessedMessageEscapeDoorVerifierAddress,
        rollupVersion: BigInt(rollupVersion),
      },
      rate,
      globalLimit,
      txLimit,
    });
    logger.info(`Deployed portal: ${portal.address}`);

    logger.info('Deploying L2 AssertedTokenContract bound to the L1 portal');
    const { contract } = await AssertedTokenContract.deploy(
      context.wallet,
      portal.address,
      'AssertedToken',
      'ATK',
      18,
      deployer,
      deployer,
    ).send({
      from: deployer,
    });
    logger.info(`AssertedTokenContract deployed at ${contract.address}`);

    logger.info('Initializing portal with the L2 bridge address');
    await portal.initialize(contract.address.toField(), { waitForReceipt: true });

    // Reify the signer with the real bridge context now that we know the portal + l2Bridge.
    const bridgeContext: BridgeContext = {
      l1Portal: portal.address,
      l1ChainId: BigInt(l1Client.chain.id),
      l2Bridge: contract.address,
      rollupVersion: BigInt(rollupVersion),
    };
    const signer = draftSigner instanceof LocalTeeSigner ? draftSigner.withBridgeContext(bridgeContext) : draftSigner;

    logger.info('Registering TEE on L1 portal against the real Nitro pipeline');
    // Split the COSE_Sign1 doc into (Sig_structure bytes, signature) and pre-compute the staging
    // map key in pure TS. Mirrors `NitroValidator.decodeAttestationTbs` byte-for-byte.
    const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(fixture.attestationCose);

    await portal.setApprovedTeePcr0(hashPcr0(pcr0), true, { waitForReceipt: true });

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
      signer.encryptionPublicKey,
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

    const l1Contracts: DeployedBridgeL1Contracts = {
      predicateAddress,
      certManagerAddress,
      nitroValidatorAddress,
      frozenNotesEscapeDoorVerifierAddress,
      frozenMessageEscapeDoorVerifierAddress,
      unprocessedMessageEscapeDoorVerifierAddress,
      portal,
      token,
    };
    const bridge = new Bridge(this.rollupSetup, l1Contracts, contract, bridgeContext, signer, deployer);
    this._bridges.push(bridge);
    return bridge;
  }
}
