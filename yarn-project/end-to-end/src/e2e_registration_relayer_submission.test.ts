import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec-labs/ethereum/contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';

import {
  ErrorsAbi,
  R1_INSTALL_CALL_GAS_BASE,
  R1_INSTALL_CALL_GAS_PER_WORD,
  R1_INSTALL_VERIFICATION_GAS,
  REGISTRATION_SWEEP_FEE,
  RegistrationControllerAbi,
  SIPAAbi,
  SIPAFactoryAbi,
  buildSipaSweepOperation,
  defaultSweepGasCeilings,
  deployDepositSubsidy,
  deployNamePortal,
  deployOperationExecutor,
  deployOxideAccountFactory,
  deployRegistrationController,
  getAuthKeys,
  getBootstrapOwner,
  getSipaSweeps,
  getUserRecord,
  readAccountMetadataRegistry,
  readNameOf,
  readUserAddress,
  setRegistrationFactory,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { fetchSipaEvents, notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import {
  L1OperationCondition,
  computeL1OperationId,
  encodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type PendingL1Operation } from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, createPublicClient, getAddress, http, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  DomainNonces,
  type RegistrationFixture,
  prepareRegistrationSipa,
} from './test_utils/deposit/identity_sweeps.js';
import { deployDepositPeriphery } from './test_utils/deposit_periphery.js';
import { deployCanonicalEntryPoint } from './test_utils/l1/entry_point.js';
import { FLOOR_CLEARING_ETH_USD, setEthUsdPrice } from './test_utils/l1/gas.js';
import {
  expectContractCode,
  expectNoContractCode,
  getL1PrivateKey,
  getL1RpcUrl,
  waitForL1,
} from './test_utils/l1/l1.js';
import { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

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
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_REGISTRATION_RELAYER_PRIVATE_KEY';
const RESOLVER_URL = 'http://resolver.local.invalid';

/// `SIPA.sweep` plus the periphery's error library, so a reverting simulation names the error it reverted with.
const SWEEP_ABI = [...SIPAAbi, ...ErrorsAbi] as const;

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
  let registrationSIPAFactory: Address;
  let registrationImplementation: EthAddress;
  let forwardingTable: EthAddress;
  let depositSubsidy: EthAddress;
  let operationExecutor: EthAddress;
  let resolverOperator: EthAddress;
  let recoveryCommitment: Fr;
  let rollupVersion: bigint;
  const domainNonces = new DomainNonces();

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
    registrationSIPAFactory = rollupSetup.registrationSIPAFactory.toString() as Address;
    accountMetadataRegistry = await readAccountMetadataRegistry(publicClient, nameRegistry);

    // A table that lists this suite's portal for the registration factory. A SIPA of the factory sweeps through it.
    const periphery = await deployDepositPeriphery(l1Client, {
      nameRegistry: rollupSetup.nameRegistry,
      depositSIPAFactory: rollupSetup.depositSIPAFactory,
      registrationSIPAFactory: rollupSetup.registrationSIPAFactory,
      portal: portal.portal.address,
      token: portal.token.address,
      rollupVersion,
      resolverUrl: RESOLVER_URL,
    });
    registrationImplementation = periphery.registrationSIPAImplementation;
    forwardingTable = periphery.forwardingTable;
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
      accountFactory,
    );
    registrationController = await deployRegistrationController(
      l1Client,
      publicClient,
      l1Client.account.address,
      nameRegistry,
      accountFactory,
      namePortal,
      portal.token.address,
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      FEE_BENEFICIARY,
    );
    await setRegistrationFactory(l1Client, publicClient, registrationController, registrationSIPAFactory, true);
    await updateRegistrationController(l1Client, publicClient, nameRegistry, registrationController);

    operationExecutor = await deployOperationExecutor(l1Client);
    depositSubsidy = await deployDepositSubsidy(
      l1Client,
      EthAddress.fromString(l1Client.account.address),
      portal.portal.address,
      operationExecutor,
      rollupSetup.priceFeed,
      defaultSweepGasCeilings(rollupSetup.sipaFactories),
    );

    // The relayer's cut of the production registration fee clears its floor at this price.
    await setEthUsdPrice(rollupSetup, FLOOR_CLEARING_ETH_USD);
    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-registration-e2e-',
      relayerPrivateKey,
      teeSigner: portal.signer,
      deployment: relayerDeploymentFor(portal, rollupSetup, {
        accountMetadataRegistry,
        broadcaster: broadcaster.address.toString(),
        depositSubsidy: depositSubsidy.toString(),
        operationExecutor: operationExecutor.toString(),
      }),
      config: {
        readL1RpcUrl,
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
        disableSubmission: false,
        // The production profit policy: the relayer's cut of the registration fee has to cover its gas.
        allowUnprofitable: false,
        l1OperationsPollIntervalMs: 2_000,
        l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
      },
    });
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  /** A registration of `name` under this suite's controller terms, swept through its deposit subsidy. */
  const prepareRegistration = (args: { name: string }): Promise<RegistrationFixture> =>
    prepareRegistrationSipa(publicClient, {
      chainId: rollupSetup.context.deployL1ContractsValues.l1Client.chain.id,
      contracts: { nameRegistry, accountMetadataRegistry, registrationSIPAFactory, accountFactory },
      domainOwner,
      nonce: domainNonces.take(),
      implementation: registrationImplementation.toString() as Address,
      forwardingTable: forwardingTable.toString() as Address,
      resolverOperator: resolverOperator.toString() as Address,
      depositSubsidy: depositSubsidy.toString() as Address,
      operationExecutor: operationExecutor.toString() as Address,
      token: portal.token.address,
      recoveryCommitment,
      rollupVersion,
      recipient: rollupSetup.context.accounts[1],
      name: args.name,
      fee: REGISTRATION_FEE,
      beneficiary: FEE_BENEFICIARY,
    });

  const broadcast = async (fixture: RegistrationFixture): Promise<PendingL1Operation> => {
    const { accounts, wallet } = rollupSetup.context;
    await new BatchCall(wallet, [
      notifySipaRecipient(portal.contract, accounts[1], {
        sharedSecretSalt: fixture.sharedSecretSalt,
        resweepable: false,
        intentHash: fixture.intentHash,
      }),
      broadcastL1Operation(broadcaster, fixture.operation),
    ]).send({ from: accounts[1] });
    const operationId = computeL1OperationId(fixture.operation);
    const discovered = await relayer.waitForOperation(operationId);
    expect(discovered.target.toString().toLowerCase()).toBe(depositSubsidy.toString().toLowerCase());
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

      // A registration bundle is one deposit subsidy call with the record, its signatures and the r1 install. It fits
      // the 2k tier.
      expect(encodeL1OperationCalldata(fixture.operation.calldata).tier.method).toBe('broadcast_l1_operation_2k');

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
      const events = await fetchSipaEvents(
        rollupSetup.context.wallet,
        portal.contract.address,
        rollupSetup.context.accounts[1],
      );
      expect(
        events.some(
          event =>
            event.sharedSecretSalt.equals(fixture.sharedSecretSalt) &&
            event.intentHash === fixture.intentHash &&
            !event.resweepable,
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
      // allowlisted beneficiary took the rest, and the whole remainder bridged.
      expect(await portal.token.read.balanceOf([FEE_BENEFICIARY])).toBe(REGISTRATION_FUNDER_CUT);
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(0n);
      expect(sweep.amount).toBe(REGISTRATION_DEPOSIT - REGISTRATION_FEE);
    },
    TIMEOUT,
  );

  it(
    'sweeps a registration at the committed fee even after the registry swaps the controller',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const fixture = await prepareRegistration({ name: 'namehash(carol.oxide.eth)' });
      const feeBefore = await portal.token.read.balanceOf([FEE_BENEFICIARY]);
      const setController = async (registrationFee: bigint) => {
        const controller = await deployRegistrationController(
          l1Client,
          publicClient,
          l1Client.account.address,
          nameRegistry,
          accountFactory,
          namePortal,
          portal.token.address,
          REGISTRATION_MIN,
          registrationFee,
          FEE_BENEFICIARY,
        );
        await setRegistrationFactory(l1Client, publicClient, controller, registrationSIPAFactory, true);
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
          address: registrationSIPAFactory,
          abi: SIPAFactoryAbi,
          functionName: 'deploySIPA',
          args: [
            fixture.intentHash,
            recoveryCommitment.toString() as Hex,
            rollupVersion,
            false,
            forwardingTable.toString() as Address,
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
      await relayer.waitForOperation(
        discovered.operationId,
        row => row.lastReason === 'simulation_reverted' || row.status === 'dropped',
      );
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(REGISTRATION_DEPOSIT);
      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(zeroAddress);

      // A controller back on the quoted schedule accepts the same intent. The SIPA now has code, so the relayer's
      // operation is a bare sweep. Its rebroadcast lets the relayer sweep it at the committed fee, and the funder
      // receives exactly its share.
      await setController(REGISTRATION_FEE);
      const sweepOnly = buildSipaSweepOperation({
        sipa: fixture.sipa,
        sipaFactory: registrationSIPAFactory,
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
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(0n);
      expect(sweep.amount).toBe(REGISTRATION_DEPOSIT - REGISTRATION_FEE);
    },
    TIMEOUT,
  );
});
