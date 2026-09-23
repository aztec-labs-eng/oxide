import { Fr } from '@aztec/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';

import {
  CANONICAL_ENTRY_POINT_V08,
  EMPTY_SIGNED_TERMS,
  ErrorsAbi,
  type R1PublicKeyArg,
  R1_INSTALL_CALL_GAS_BASE,
  R1_INSTALL_CALL_GAS_PER_WORD,
  R1_INSTALL_VERIFICATION_GAS,
  REGISTRATION_SWEEP_FEE,
  RegistrationControllerAbi,
  SIPAAbi,
  SIPAFactoryAbi,
  type UserRecordArg,
  accountPersonalSignHash,
  buildNameClaimTypedData,
  buildR1InstallUserOp,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  deployDepositSubsidy,
  deployNamePortal,
  deployOperationExecutor,
  deployOxideAccountFactory,
  deployRegistrationController,
  encodeRegistrationIntentData,
  encodeRegistrationProofs,
  encodeRegistrationRecord,
  getAccountNonce,
  getAuthKeys,
  getBootstrapOwner,
  getSipaSweeps,
  getUserOpHash,
  getUserRecord,
  predictAccountAddressLocally,
  predictSIPA,
  readAccountMetadataRegistry,
  readNameOf,
  readUserAddress,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation, broadcastSipa, fetchSipaNotes } from '@oxide/oxide-client/broadcaster_calls.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
  encodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type PendingL1Operation } from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  toBytes,
  zeroAddress,
  zeroHash,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { deployDepositPeriphery } from './test_utils/deposit_periphery.js';
import { deployCanonicalEntryPoint } from './test_utils/entry_point.js';
import { expectContractCode, expectNoContractCode, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1.js';
import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RelayerHarness } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';
import { hashToScalar, privateR1KeyToPublicKey } from './utils.js';

const TIMEOUT = 600_000;
const TOKEN_MINT_AMOUNT = 10n ** 21n;
/// Clears `REGISTRATION_MIN + REGISTRATION_FEE`.
const REGISTRATION_DEPOSIT = 100n * 10n ** 18n;
const REGISTRATION_MIN = 95n * 10n ** 17n;
/// The whole fee a registration is charged, the schedule every deployment env carries: the registration
/// implementation's `REGISTRATION_SWEEP_FEE` (0.5) to the relayer, the remaining 4.5 to the funder.
const REGISTRATION_FEE = 5n * 10n ** 18n;
const REGISTRATION_FUNDER_CUT = REGISTRATION_FEE - REGISTRATION_SWEEP_FEE;
/// The controller's allowlisted funder (seeded as id 0), and the beneficiary every intent here commits; a plain EOA
/// stands in for the FPC funder.
const FEE_BENEFICIARY = '0x00000000000000000000000000000000000d8190' as Address;
/// The flat FPC cut the registration implementation pins, taken out of the bridged remainder, and the beneficiary the
/// operator entry and every intent here name for it. Another plain EOA, so the two fee legs stay apart.
const FPC_CUT = 25n;
const FPC_BENEFICIARY = '0x00000000000000000000000000000000000f9c00' as Address;
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_REGISTRATION_RELAYER_PRIVATE_KEY';
const RESOLVER_URL = 'http://resolver.local.invalid';
/// The registry only accepts on-curve public keys and this suite never resolves a name, so the record carries the
/// secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/// `SIPA.sweep` plus the periphery's error library, so a reverting simulation names the error it reverted with.
const SWEEP_ABI = [...SIPAAbi, ...ErrorsAbi] as const;

interface RegistrationFixture {
  bootstrap: PrivateKeyAccount;
  /** The bootstrap key's 4337 account: the record's `owner` and the account the sweep deploys. */
  owner: Address;
  /** The P-256 key the sweep installs on that account. */
  r1Key: R1PublicKeyArg;
  nameHash: Hex;
  intentData: Hex;
  intentHash: Hex;
  proofs: Hex;
  sipa: Address;
  sharedSecretSalt: Fr;
  operation: BroadcastL1Operation;
}

/** The registration-by-deposit flow end to end over the real relayer. */
describe('e2e_registration_relayer_submission', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  // `RollupSetup` makes the direct-write account the registry owner and the domain owner, so its key signs the
  // NameClaim every registration consumes.
  const domainOwner = privateKeyToAccount(getL1PrivateKey(L1_DIRECT_WRITE_ACCOUNT_INDEX));

  let rollupSetup: RollupSetup;
  let portal: Portal;
  let publicClient: PublicClient;
  let broadcaster: BroadcasterContract;
  let relayer: RelayerHarness;
  let accountFactory: Address;
  let registrationController: Address;
  let namePortal: Address;
  let nameRegistry: Address;
  let accountMetadataRegistry: Address;
  let sipaFactory: Address;
  let registrationImplementation: EthAddress;
  let depositSubsidy: EthAddress;
  let operationExecutor: EthAddress;
  let resolverOperator: EthAddress;
  let recoveryCommitment: Fr;
  let rollupVersion: bigint;
  let nextDomainNonce = 1n;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    const l1Client = deployL1ContractsValues.l1Client;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    recoveryCommitment = deriveRecoveryCommitment(Fr.random(), EthAddress.random());
    expect(domainOwner.address).toBe(l1Client.account.address);
    const readL1RpcUrl = getL1RpcUrl(rollupSetup);
    publicClient = createPublicClient({ chain: l1Client.chain, transport: http(readL1RpcUrl), ccipRead: false });

    await deployMulticall3(l1Client, logger);
    await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);
    // The sweep installs the owner's r1 key through the EntryPoint `OxideAccount` pins.
    await deployCanonicalEntryPoint(l1Client, publicClient);

    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: TOKEN_MINT_AMOUNT });
    broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

    nameRegistry = rollupSetup.nameRegistry.toString() as Address;
    sipaFactory = rollupSetup.sipaFactory.toString() as Address;
    accountMetadataRegistry = await readAccountMetadataRegistry(publicClient, nameRegistry);

    // The registration implementation is deployed against this suite's portal and blessed on the factory here;
    // a SIPA of it only sweeps once it is.
    const periphery = await deployDepositPeriphery(l1Client, {
      nameRegistry: rollupSetup.nameRegistry,
      sipaFactory: rollupSetup.sipaFactory,
      portal: portal.portal.address,
      resolverUrl: RESOLVER_URL,
      fpcCut: FPC_CUT,
      fpcBeneficiary: EthAddress.fromString(FPC_BENEFICIARY),
    });
    registrationImplementation = periphery.registrationSIPAImplementation;
    resolverOperator = periphery.resolverOperator;

    // The registration policy: the portal underlying is the fee token, so a registration deposit flows through the
    // same portal a plain deposit does.
    accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
    // The controller binds a name portal immutably, so one exists even though no registration here asks to be
    // relayed to L2.
    namePortal = await deployNamePortal(
      l1Client,
      publicClient,
      nameRegistry,
      deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address,
    );
    registrationController = await deployRegistrationController(
      l1Client,
      publicClient,
      nameRegistry,
      sipaFactory,
      accountFactory,
      namePortal,
      portal.token.address,
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      FEE_BENEFICIARY,
    );
    await updateRegistrationController(l1Client, publicClient, nameRegistry, registrationController);

    depositSubsidy = await deployDepositSubsidy(
      l1Client,
      EthAddress.fromString(l1Client.account.address),
      portal.portal.address,
      rollupSetup.priceFeed,
      rollupSetup.sipaFactory,
    );
    operationExecutor = await deployOperationExecutor(l1Client);

    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-registration-e2e-',
      relayerPrivateKey,
      teeSigner: portal.signer,
      deployment: {
        chainId: BigInt(l1Client.chain.id),
        label: 'local',
        portal: portal.portal.address.toString(),
        l2Token: portal.contract.address.toString(),
        rollupVersion,
        nameRegistry,
        accountMetadataRegistry,
        sipaFactory,
        broadcaster: broadcaster.address.toString(),
        enclaveUrl: '',
        depositSubsidy: depositSubsidy.toString(),
        withdrawalSubsidy: portal.withdrawalSubsidyAddress.toString(),
        proverSubsidy: portal.proverSubsidyAddress.toString(),
        plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
        operationExecutor: operationExecutor.toString(),
        fpcFunder: portal.fpcFunderAddress.toString(),
      },
      config: {
        readL1RpcUrl,
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
        workerId: 'e2e-registration-relayer',
        leaseTtlMs: 30_000,
        disableSubmission: false,
        allowUnprofitable: true,
        l1OperationsPollIntervalMs: 2_000,
        l1OperationsSubmission: { retryBackoffMs: 0, maxRetries: 10 },
      },
    });
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  /**
   * Everything a payer settles before funding: the identity record (owner, name, metadata record), the
   * authorizations the sweep reveals, and the SIPA address all of it commits to.
   */
  const prepareRegistration = async (args: { name: string }): Promise<RegistrationFixture> => {
    const { l1Client } = rollupSetup.context.deployL1ContractsValues;
    const bootstrap = privateKeyToAccount(generatePrivateKey());
    const owner = predictAccountAddressLocally(accountFactory, bootstrap.address);
    const nameHash = keccak256(toBytes(args.name));
    const record: UserRecordArg = {
      l2Address: rollupSetup.context.accounts[1].toString() as Hex,
      rollupVersion,
      publicKey: SECP256K1_G,
      resolverOperator: resolverOperator.toString() as Address,
    };

    // The remainder of the deposit bridges to this L2 recipient, exactly as a plain deposit's does.
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = bytesToHex(
      (await computeRecipientCommitment(sharedSecretSalt, rollupSetup.context.accounts[1])).toBuffer(),
    );
    const intentData = encodeRegistrationIntentData({
      owner,
      nameHash,
      record,
      fee: REGISTRATION_FEE,
      beneficiary: FEE_BENEFICIARY,
      recipientCommitment,
      // No L2 name relay: this suite asserts the L1 sweep.
      namePortalRecipient: zeroHash,
      // The implementation's FPC cut goes here, out of the bridged remainder.
      fpcBeneficiary: FPC_BENEFICIARY,
    });
    const intentHash = keccak256(intentData);

    // The address the payer funds, which the consent below names.
    const sipa = await predictSIPA(
      publicClient,
      sipaFactory,
      registrationImplementation.toString() as Address,
      intentHash,
      recoveryCommitment.toString() as Hex,
      rollupVersion,
      false,
    );

    // Consent covers the record slice, bound to this chain, this metadata registry, and the settling address. One
    // signature authorizes one address. The owner account validates it through ERC-1271, so the bootstrap key signs
    // the account's ERC-7739 PersonalSign wrapper of the digest.
    const recordData = encodeRegistrationRecord(owner, nameHash, record);
    const consentDigest = keccak256(
      encodeAbiParameters(
        [{ type: 'bytes' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }],
        [recordData, BigInt(l1Client.chain.id), accountMetadataRegistry, sipa],
      ),
    );
    const consentSig = await bootstrap.sign({ hash: accountPersonalSignHash(owner, l1Client.chain.id, consentDigest) });

    const nonce = nextDomainNonce++;
    const deadline = (await publicClient.getBlock()).timestamp + 3_600n;
    const domainAuth = {
      nonce,
      deadline,
      signature: await domainOwner.signTypedData(
        buildNameClaimTypedData({
          chainId: l1Client.chain.id,
          nameRegistry,
          nameHash,
          userAddress: owner,
          nonce,
          deadline,
        }),
      ),
    };

    // The r1 install: the controller rebuilds this exact UserOp at sweep time, so the bootstrap key signs its hash.
    const r1Key = privateR1KeyToPublicKey(hashToScalar(`r1:${args.name}`, P256_N));
    const installOp = buildR1InstallUserOp(
      owner,
      await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner),
      r1Key,
      '0x',
    );
    const r1Install = {
      ...r1Key,
      metadata: '0x' as Hex,
      signature: await bootstrap.sign({
        hash: await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, installOp),
      }),
    };

    const proofs = encodeRegistrationProofs({
      consentSig,
      bootstrap: bootstrap.address,
      domainAuth,
      signedTerms: EMPTY_SIGNED_TERMS,
      r1Install,
    });

    const sweep = buildSipaDeployAndSweepOperation({
      sipa,
      sipaFactory,
      deployArgs: {
        implementation: registrationImplementation.toString() as Address,
        intentHash,
        recoveryCommitment: recoveryCommitment.toString() as Hex,
        rollupVersion,
        resweepable: false,
      },
      sweepArgs: { token: portal.token.address, relayer: operationExecutor.toString() as Address, intentData, proofs },
      depositSubsidy: depositSubsidy.toString() as Address,
      payoutToken: portal.token.address,
      condition: L1OperationCondition.immediate(),
    });

    return {
      bootstrap,
      owner,
      r1Key,
      nameHash,
      intentData,
      intentHash,
      proofs,
      sipa,
      sharedSecretSalt,
      operation: sweep,
    };
  };

  const broadcast = async (fixture: RegistrationFixture): Promise<PendingL1Operation> => {
    const { accounts } = rollupSetup.context;
    await broadcastSipa(
      broadcaster,
      {
        recipient: accounts[1],
        sharedSecretSalt: fixture.sharedSecretSalt,
        resweepable: false,
        intentHash: fixture.intentHash,
      },
      fixture.operation,
    ).send({ from: accounts[1] });
    const operationId = computeL1OperationId(fixture.operation);
    const discovered = await retryUntil(
      async () => {
        relayer.assertHealthy();
        return await relayer.store.getPendingL1Operation(operationId);
      },
      'registration L1 operation discovery from the L2 broadcast',
      120,
      1,
    );
    expect(discovered.target.toString().toLowerCase()).toBe(MULTI_CALL_3_ADDRESS.toLowerCase());
    return discovered;
  };

  /** Funds the SIPA the way a payer does, then broadcasts the sweep on L2 and waits for the relayer to see it. */
  const fundAndBroadcast = async (fixture: RegistrationFixture) => {
    const { l1Client } = rollupSetup.context.deployL1ContractsValues;
    await expectNoContractCode(l1Client, fixture.sipa);
    await waitForL1(l1Client, await portal.token.write.transfer([fixture.sipa, REGISTRATION_DEPOSIT]));
    return await broadcast(fixture);
  };

  it('mirrors the controller r1 install gas constants', async () => {
    const read = (functionName: string) =>
      publicClient.readContract({
        address: registrationController,
        abi: RegistrationControllerAbi,
        functionName,
      } as any);
    expect(await read('R1_INSTALL_VERIFICATION_GAS')).toBe(R1_INSTALL_VERIFICATION_GAS);
    expect(await read('R1_INSTALL_CALL_GAS_BASE')).toBe(R1_INSTALL_CALL_GAS_BASE);
    expect(await read('R1_INSTALL_CALL_GAS_PER_WORD')).toBe(R1_INSTALL_CALL_GAS_PER_WORD);
  });

  it(
    'sweeps a broadcast registration: claims the name and deploys the account',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;

      const fixture = await prepareRegistration({ name: 'namehash(alice.oxide.eth)' });

      // A registration bundle carries the record, its signatures and the r1 install next to the deploy; it
      // outgrows the 2k tier and rides the 4k one.
      expect(encodeL1OperationCalldata(fixture.operation.calldata).tier.method).toBe('broadcast_l1_operation_4k');

      await expectNoContractCode(l1Client, fixture.owner);
      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(zeroAddress);

      fixture.operation = {
        ...fixture.operation,
        condition: L1OperationCondition.balance(
          EthAddress.fromString(portal.token.address),
          EthAddress.fromString(fixture.sipa),
        ),
      };
      await broadcast(fixture);
      const notes = await fetchSipaNotes(broadcaster, rollupSetup.context.accounts[1]);
      expect(
        notes.some(
          note =>
            note.sharedSecretSalt.equals(fixture.sharedSecretSalt) &&
            note.intentHash === fixture.intentHash &&
            !note.resweepable,
        ),
      ).toBe(true);

      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(0n);
      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(zeroAddress);
      await waitForL1(l1Client, await portal.token.write.transfer([fixture.sipa, REGISTRATION_DEPOSIT]));

      const sweep = await retryUntil(
        async () => {
          relayer.assertHealthy();
          const sweeps = await getSipaSweeps(publicClient, fixture.sipa);
          return sweeps.length === 1 ? sweeps[0] : undefined;
        },
        'registration SIPA sweep',
        120,
        1,
      );

      // (a) the name is registered to the record's owner
      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(fixture.owner);
      expect(await readNameOf(publicClient, nameRegistry, fixture.owner)).toBe(fixture.nameHash);
      expect((await getUserRecord(publicClient, accountMetadataRegistry, fixture.owner)).l2Address).toBe(
        rollupSetup.context.accounts[1].toString(),
      );

      // (b) the owner's 4337 account is deployed, on the bootstrap key the proofs named
      await expectContractCode(l1Client, fixture.owner);
      expect(await getBootstrapOwner(publicClient, fixture.owner)).toBe(fixture.bootstrap.address);

      // (c) the sweep installed the r1 key through the EntryPoint, with no ETH on the account
      const authKeys = await getAuthKeys(publicClient, fixture.owner);
      expect(authKeys).toHaveLength(1);
      expect(authKeys[0].key).toEqual(fixture.r1Key);

      // (d) the funds moved as the committed routing said. One fee: the relayer's cut came out of it, the
      // allowlisted beneficiary took the rest; the FPC cut came out of the remainder, and the rest bridged.
      expect(await portal.token.read.balanceOf([FEE_BENEFICIARY])).toBe(REGISTRATION_FUNDER_CUT);
      expect(await portal.token.read.balanceOf([FPC_BENEFICIARY])).toBe(FPC_CUT);
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(0n);
      expect(sweep.amount).toBe(REGISTRATION_DEPOSIT - REGISTRATION_FEE - FPC_CUT);
    },
    TIMEOUT,
  );

  it(
    'settles at the committed fee even after the registry swaps the controller',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const fixture = await prepareRegistration({ name: 'namehash(carol.oxide.eth)' });
      const feeBefore = await portal.token.read.balanceOf([FEE_BENEFICIARY]);
      const fpcBefore = await portal.token.read.balanceOf([FPC_BENEFICIARY]);
      const setController = async (registrationFee: bigint) => {
        const controller = await deployRegistrationController(
          l1Client,
          publicClient,
          nameRegistry,
          sipaFactory,
          accountFactory,
          namePortal,
          portal.token.address,
          REGISTRATION_MIN,
          registrationFee,
          FEE_BENEFICIARY,
        );
        await updateRegistrationController(l1Client, publicClient, nameRegistry, controller);
        return getAddress(controller);
      };

      // The registry swaps in a controller that asks three times the fee after the payer computed the address. The
      // intent committed the fee the payer was quoted, and the base pays only that, so the new controller can refuse
      // the sweep but cannot take the higher fee out of the funded deposit.
      await setController(REGISTRATION_FEE * 3n);
      const discovered = await fundAndBroadcast(fixture);
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: sipaFactory,
          abi: SIPAFactoryAbi,
          functionName: 'deploySIPA',
          args: [
            registrationImplementation.toString() as Address,
            fixture.intentHash,
            recoveryCommitment.toString() as Hex,
            rollupVersion,
            false,
          ],
        }),
      );
      await expect(
        publicClient.simulateContract({
          account: l1Client.account,
          address: fixture.sipa,
          abi: SWEEP_ABI,
          functionName: 'sweep',
          args: [portal.token.address, l1Client.account.address, fixture.intentData, fixture.proofs],
        }),
      ).rejects.toThrow(/RegistrationController__FeeMismatch/);
      await retryUntil(
        async () => {
          relayer.assertHealthy();
          const row = await relayer.store.getPendingL1Operation(discovered.operationId);
          return row?.lastReason === 'simulation_reverted' || row?.status === 'dropped' ? true : undefined;
        },
        'relayer evaluated the registration under the re-priced controller',
        120,
        1,
      );
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(REGISTRATION_DEPOSIT);
      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(zeroAddress);

      // A controller back on the quoted schedule accepts the same intent. The SIPA now has code, so the deploy leg
      // the payer's first bundle carried would collide on the CREATE2 address; the settling operation is a bare
      // sweep of the deployed SIPA. Its rebroadcast lets the relayer settle at the committed fee, and the funder
      // receives exactly its share.
      await setController(REGISTRATION_FEE);
      const sweepOnly = buildSipaSweepOperation({
        sipa: fixture.sipa,
        sweepArgs: {
          token: portal.token.address,
          relayer: operationExecutor.toString() as Address,
          intentData: fixture.intentData,
          proofs: fixture.proofs,
        },
        depositSubsidy: depositSubsidy.toString() as Address,
        payoutToken: portal.token.address,
        condition: L1OperationCondition.immediate(),
      });
      await broadcastL1Operation(broadcaster, sweepOnly).send({ from: rollupSetup.context.accounts[1] });
      const sweep = await retryUntil(
        async () => {
          relayer.assertHealthy();
          const sweeps = await getSipaSweeps(publicClient, fixture.sipa);
          return sweeps.length === 1 ? sweeps[0] : undefined;
        },
        'registration SIPA sweep after the controller swap',
        180,
        1,
      );

      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(fixture.owner);
      expect(await portal.token.read.balanceOf([FEE_BENEFICIARY])).toBe(feeBefore + REGISTRATION_FUNDER_CUT);
      expect(await portal.token.read.balanceOf([FPC_BENEFICIARY])).toBe(fpcBefore + FPC_CUT);
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(0n);
      expect(sweep.amount).toBe(REGISTRATION_DEPOSIT - REGISTRATION_FEE - FPC_CUT);
    },
    TIMEOUT,
  );
});
