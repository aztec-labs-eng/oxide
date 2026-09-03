import { Fr } from '@aztec/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';

import {
  DepositFeeStoreAbi,
  EMPTY_SIGNED_TERMS,
  ENTRY_POINT_V08,
  ErrorsAbi,
  SIPAAbi,
  SIPAFactoryAbi,
  type UserRecordArg,
  XMTP_KV_KEY,
  buildNameClaimTypedData,
  buildXmtpBindingUserOpForSigning,
  deployDepositSubsidyManager,
  deployOxideAccountFactory,
  deployRegistrationController,
  encodeIntentPayload,
  encodeRegistrationIntentData,
  encodeRegistrationProofs,
  encodeRegistrationRecord,
  getAccountData,
  getAccountNonce,
  getBootstrapOwner,
  getSipaSweeps,
  getUserRecord,
  predictAccountAddressLocally,
  predictSIPA,
  readAccountMetadataRegistry,
  readNameOf,
  readRegistrationSIPAImplementation,
  readSipaSwept,
  readUserAddress,
  signK1UserOpHash,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { BYTES_PER_FIELD } from '@oxide/oxide-lib/field_bytes.js';
import { SIPA_INTENT_BROADCAST_TIERS, packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  getContract,
  hexToBytes,
  http,
  keccak256,
  recoverMessageAddress,
  sliceHex,
  toBytes,
  zeroAddress,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { deployDepositPeriphery } from './test_utils/deposit_periphery.js';
import { deployCanonicalEntryPoint } from './test_utils/entry_point.js';
import { expectContractCode, expectNoContractCode, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1.js';
import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RelayerHarness } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const TOKEN_MINT_AMOUNT = 10n ** 21n;
/// Clears `REGISTRATION_MIN + REGISTRATION_FEE` with room for the pool's deposit fee.
const REGISTRATION_DEPOSIT = 100n * 10n ** 18n;
const REGISTRATION_MIN = 10n * 10n ** 18n;
const REGISTRATION_FEE = 10n ** 18n;
/// Beneficiary id 0 on the controller's allowlist; a plain EOA stands in for the FPC funder.
const FEE_BENEFICIARY = '0x00000000000000000000000000000000000d8190' as Address;
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_REGISTRATION_RELAYER_PRIVATE_KEY';
const RESOLVER_URL = 'http://resolver.local.invalid';
/// The registry only accepts on-curve public keys and this suite never resolves a name, so the record carries the
/// secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};
/// The wallet's XMTP binding envelope, replicated here because it lives in another repo (the wallet's
/// `packages/sdk/src/xmtp/xmtpBinding.ts`): packed `version(1) ++ xmtpAddress(20) ++ sig(65)`, where `sig` is an
/// EIP-191 `personal_sign` by the XMTP key over `xmtpBindingMessage`. A reader accepts the binding only when that
/// signature recovers to the packed address, which is what proves the XMTP key authorized binding to THIS account on
/// THIS chain — so the sweep has to carry an envelope that still verifies, not merely 86 intact bytes.
const XMTP_BINDING_VERSION = 1;
const XMTP_BINDING_ENVELOPE_LENGTH = 86;

const xmtpBindingMessage = (chainId: number, account: Address) =>
  `OBSIDION_XMTP_BINDING:${XMTP_BINDING_VERSION}:${chainId}:${account.toLowerCase()}`;

const buildXmtpBinding = async (xmtp: PrivateKeyAccount, chainId: number, account: Address): Promise<Hex> => {
  const sig = await xmtp.signMessage({ message: xmtpBindingMessage(chainId, account) });
  const packed = new Uint8Array(XMTP_BINDING_ENVELOPE_LENGTH);
  packed[0] = XMTP_BINDING_VERSION;
  packed.set(hexToBytes(xmtp.address), 1);
  packed.set(hexToBytes(sig), 21);
  return bytesToHex(packed);
};

/// One deterministic envelope, pinned byte for byte so a layout or signed-message change is visible in the diff:
/// XMTP key `0x01…01` (address 0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1), chain id 1, the account below.
const PINNED_XMTP_KEY = `0x${'01'.repeat(32)}` as Hex;
const PINNED_XMTP_ACCOUNT = '0x000000000000000000000000000000000000be1a' as Address;
const PINNED_XMTP_BINDING =
  '0x011a642f0e3c3af545e7acbd38b07251b3990914f123561720df93ea023bcb5d9e40e8a023403265dc06a12515098df553' +
  '52099b302b17b9a253e4ecfa3067171ce654f3c013eeedc487b8a37cf4879c0d571ee4f41c';

/// The abi-encoded `(intentData, proofs)` a registration broadcasts, to the byte: the fixed-width record plus the
/// 86-byte envelope and three 65-byte signatures. Pinned so a format change moves a number here rather than quietly
/// changing which broadcast tier the payload lands in.
const REGISTRATION_PAYLOAD_BYTES = 1440;
/// `SIPA.sweep` plus the periphery's error library, so a reverting simulation names the error it reverted with.
const SWEEP_ABI = [...SIPAAbi, ...ErrorsAbi] as const;

interface RegistrationFixture {
  bootstrap: PrivateKeyAccount;
  /** The bootstrap key's 4337 account: the record's `owner` and the account the binding is written into. */
  owner: Address;
  /** The XMTP identity the binding names — a different key from `bootstrap`, as it is on a real wallet. */
  xmtp: PrivateKeyAccount;
  nameHash: Hex;
  binding: Hex;
  intentData: Hex;
  intentHash: Hex;
  proofs: Hex;
  sipa: Address;
  sharedSecretSalt: Fr;
  broadcast: ReturnType<typeof packIntentPayload>;
}

/**
 * The registration-by-deposit flow end to end over the real relayer: a registration intent carrying an XMTP binding is
 * broadcast on L2 through the tiered broadcaster, the relayer discovers it from the broadcast's public call arguments
 * and sweeps the funded SIPA, and the sweep claims the name, deploys the owner's 4337 account and writes the binding
 * into it through the canonical EntryPoint.
 */
describe('e2e_registration_relayer_submission', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  // `RollupSetup` makes the direct-write account the registry owner and the domain owner, so its key signs the
  // NameClaim every registration consumes.
  const domainOwner = privateKeyToAccount(getL1PrivateKey(L1_DIRECT_WRITE_ACCOUNT_INDEX));

  let rollupSetup: RollupSetup;
  let portal: Portal;
  let publicClient: PublicClient;
  let broadcaster: SIPABroadcasterContract;
  let relayer: RelayerHarness;
  let accountFactory: Address;
  let registrationController: Address;
  let nameRegistry: Address;
  let accountMetadataRegistry: Address;
  let sipaFactory: Address;
  let registrationImplementation: EthAddress;
  let depositFeeStore: EthAddress;
  let depositSubsidyManager: EthAddress;
  let resolverOperator: EthAddress;
  let recoveryAddress: EthAddress;
  let rollupVersion: bigint;
  let depositFee: bigint;
  let nextDomainNonce = 1n;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    const l1Client = deployL1ContractsValues.l1Client;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    recoveryAddress = EthAddress.fromString(l1Client.account.address);
    expect(domainOwner.address).toBe(l1Client.account.address);
    const readL1RpcUrl = getL1RpcUrl(rollupSetup);
    publicClient = createPublicClient({ chain: l1Client.chain, transport: http(readL1RpcUrl), ccipRead: false });

    await deployMulticall3(l1Client, logger);
    await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);
    // The binding write rides a UserOperation, so the chain needs the v0.8 EntryPoint at the address the account and
    // the controller both hardcode.
    await deployCanonicalEntryPoint(l1Client, publicClient);

    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: TOKEN_MINT_AMOUNT });
    broadcaster = (await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

    nameRegistry = rollupSetup.nameRegistry.toString() as Address;
    sipaFactory = rollupSetup.sipaFactory.toString() as Address;
    accountMetadataRegistry = await readAccountMetadataRegistry(publicClient, nameRegistry);
    registrationImplementation = EthAddress.fromString(
      await readRegistrationSIPAImplementation(publicClient, sipaFactory),
    );

    const periphery = await deployDepositPeriphery(l1Client, {
      nameRegistry: rollupSetup.nameRegistry,
      depositPool: portal.pool.address,
      resolverUrl: RESOLVER_URL,
    });
    depositFeeStore = periphery.depositFeeStore;
    resolverOperator = periphery.resolverOperator;
    depositFee = await getContract({
      address: depositFeeStore.toString() as Address,
      abi: DepositFeeStoreAbi,
      client: l1Client,
    }).read.depositFee([portal.token.address]);

    // The registration policy: the portal underlying is the fee token, so a registration deposit flows through the
    // same pool a plain deposit does.
    accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
    registrationController = await deployRegistrationController(
      l1Client,
      publicClient,
      nameRegistry,
      sipaFactory,
      accountFactory,
      portal.token.address,
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      FEE_BENEFICIARY,
    );
    await updateRegistrationController(l1Client, publicClient, nameRegistry, registrationController);

    depositSubsidyManager = await deployDepositSubsidyManager(
      l1Client,
      EthAddress.fromString(l1Client.account.address),
      portal.portal.address,
      rollupSetup.priceFeed,
    );

    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-registration-e2e-',
      relayerPrivateKey,
      deployment: {
        chainId: BigInt(l1Client.chain.id),
        portal: portal.portal.address.toString(),
        l2Token: portal.contract.address.toString(),
        rollupVersion,
        nameRegistry,
        sipaFactory,
        sipaBroadcaster: broadcaster.address.toString(),
        enclaveUrl: '',
        depositSubsidyManager: depositSubsidyManager.toString(),
        withdrawalSubsidyManager: portal.withdrawalSubsidyManagerAddress.toString(),
        operationExecutor: '0x0000000000000000000000000000000000000001',
        fpcFunder: portal.fpcFunderAddress.toString(),
      },
      config: {
        version: 'local',
        readL1RpcUrl,
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['deposits'],
        signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
        resolverScope: 'allowlist',
        resolverAllowlist: [resolverOperator],
        workerId: 'e2e-registration-relayer',
        leaseTtlMs: 30_000,
        depositPollIntervalMs: 1_000,
        disableSubmission: false,
        allowUnprofitable: true,
        depositSubmission: { minProfit: 0n, retryBackoffMs: 0, batchSize: 10 },
      },
    });
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  /**
   * Everything a payer settles before funding: the identity record (owner, name, metadata record, binding), the
   * authorizations the sweep reveals, and the SIPA address all of it commits to. The binding is a real envelope the
   * XMTP key signs over the predicted owner and this chain. `bindingSigner` defaults to the owner's own bootstrap key
   * — the negative case passes another key to forge the binding authorization while leaving every committed byte
   * untouched.
   */
  const prepareRegistration = async (args: {
    name: string;
    xmtp: PrivateKeyAccount;
    bindingSigner?: PrivateKeyAccount;
  }): Promise<RegistrationFixture> => {
    const { l1Client } = rollupSetup.context.deployL1ContractsValues;
    const bootstrap = privateKeyToAccount(generatePrivateKey());
    const owner = predictAccountAddressLocally(accountFactory, bootstrap.address);
    const binding = await buildXmtpBinding(args.xmtp, l1Client.chain.id, owner);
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
      xmtpBinding: binding,
      beneficiaryId: 0n,
      recipientCommitment,
    });
    const intentHash = keccak256(intentData);

    // Consent covers the record slice — including the binding value — bound to this chain and metadata registry.
    const recordData = encodeRegistrationRecord(owner, nameHash, record, binding);
    const consentSig = await bootstrap.sign({
      hash: keccak256(
        encodeAbiParameters(
          [{ type: 'bytes' }, { type: 'uint256' }, { type: 'address' }],
          [recordData, BigInt(l1Client.chain.id), accountMetadataRegistry],
        ),
      ),
    });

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

    // The one operation the controller will rebuild; the EntryPoint itself supplies the hash to sign.
    const { userOpHash } = await buildXmtpBindingUserOpForSigning(publicClient, {
      account: owner,
      binding,
    });
    const bindingUserOpSig = await signK1UserOpHash(args.bindingSigner ?? bootstrap, userOpHash);

    const proofs = encodeRegistrationProofs({
      consentSig,
      domainAuth,
      signedTerms: EMPTY_SIGNED_TERMS,
      bindingUserOpSig,
    });
    const sipa = await predictSIPA(
      publicClient,
      sipaFactory,
      registrationImplementation.toString() as Address,
      intentHash,
      recoveryAddress.toString() as Address,
      rollupVersion,
      portal.pool.address.toString() as Address,
      depositFeeStore.toString() as Address,
      false,
    );

    return {
      bootstrap,
      owner,
      xmtp: args.xmtp,
      nameHash,
      binding,
      intentData,
      intentHash,
      proofs,
      sipa,
      sharedSecretSalt,
      broadcast: packIntentPayload(Buffer.from(encodeIntentPayload(intentData, proofs).slice(2), 'hex')),
    };
  };

  /** Funds the SIPA the way a payer does, then broadcasts the intent on L2 and waits for the relayer to see it. */
  const fundAndBroadcast = async (fixture: RegistrationFixture) => {
    const { accounts, deployL1ContractsValues } = rollupSetup.context;
    const { l1Client } = deployL1ContractsValues;
    const { tier, bytesLen, fields } = fixture.broadcast;

    await expectNoContractCode(l1Client, fixture.sipa);
    await waitForL1(l1Client, await portal.token.write.transfer([fixture.sipa, REGISTRATION_DEPOSIT]));

    const intentHashBig = BigInt(fixture.intentHash);
    await broadcaster.methods[tier.method](
      accounts[1],
      fixture.sharedSecretSalt,
      intentHashBig >> 128n,
      intentHashBig & ((1n << 128n) - 1n),
      registrationImplementation,
      recoveryAddress,
      portal.pool.address,
      depositFeeStore,
      false,
      bytesLen,
      fields,
    ).send({ from: accounts[1] });

    const known = await retryUntil(
      async () => {
        relayer.assertHealthy();
        const sipas = await relayer.store.listKnownSIPAs();
        return sipas.find(sipa => sipa.intentHash.toString().toLowerCase() === fixture.intentHash.toLowerCase());
      },
      'registration SIPA discovery from the L2 broadcast',
      120,
      1,
    );
    expect(known.sipa.toString().toLowerCase()).toBe(fixture.sipa.toLowerCase());
    expect(known.implementation.equals(registrationImplementation)).toBe(true);
    return known;
  };

  it(
    'sweeps a broadcast registration: claims the name, deploys the account, and writes the XMTP binding',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const chainId = l1Client.chain.id;
      // The envelope format itself: any change to the layout or the signed message moves these bytes.
      expect(await buildXmtpBinding(privateKeyToAccount(PINNED_XMTP_KEY), 1, PINNED_XMTP_ACCOUNT)).toBe(
        PINNED_XMTP_BINDING,
      );

      const fixture = await prepareRegistration({
        name: 'namehash(alice.oxide.eth)',
        xmtp: privateKeyToAccount(generatePrivateKey()),
      });

      // The registration payload is what forced the large tier into existence: a deposit's 160 bytes fit the small
      // one, this does not.
      const [small, large] = SIPA_INTENT_BROADCAST_TIERS;
      expect(fixture.broadcast.tier.method).toBe('broadcast_sipa_large');
      expect(fixture.broadcast.tier).toBe(large);
      expect(fixture.broadcast.bytesLen).toBe(REGISTRATION_PAYLOAD_BYTES);
      expect(fixture.broadcast.bytesLen).toBeGreaterThan(small.fields * BYTES_PER_FIELD);
      expect(fixture.broadcast.bytesLen).toBeLessThanOrEqual(large.fields * BYTES_PER_FIELD);

      await expectNoContractCode(l1Client, fixture.owner);
      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(zeroAddress);

      await fundAndBroadcast(fixture);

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

      // (b) the owner's 4337 account is deployed, on the bootstrap key the consent signature recovered to
      await expectContractCode(l1Client, fixture.owner);
      expect(await getBootstrapOwner(publicClient, fixture.owner)).toBe(fixture.bootstrap.address);

      // (c) the binding is stored under the pinned KV slot, byte for byte, and it got there through the EntryPoint
      const stored = await getAccountData(publicClient, fixture.owner, XMTP_KV_KEY);
      expect(stored).toBe(fixture.binding);
      expect(await getAccountNonce(publicClient, ENTRY_POINT_V08, fixture.owner)).toBe(1n);

      // (d) and the envelope read back off chain still VERIFIES under the check a wallet reader performs: recover the
      // signer of the message naming this account and this chain, and require it to be the packed XMTP address. That
      // is what makes the owner reachable — bytes surviving the sweep is not the same claim.
      const storedBytes = hexToBytes(stored);
      expect(storedBytes.length).toBe(XMTP_BINDING_ENVELOPE_LENGTH);
      expect(storedBytes[0]).toBe(XMTP_BINDING_VERSION);
      const packedXmtpAddress = getAddress(bytesToHex(storedBytes.slice(1, 21)));
      const recovered = await recoverMessageAddress({
        message: xmtpBindingMessage(chainId, fixture.owner),
        signature: bytesToHex(storedBytes.slice(21)),
      });
      expect(recovered).toBe(packedXmtpAddress);
      expect(recovered).toBe(fixture.xmtp.address);

      // The same check rejects an envelope whose signature names another account or another chain, even though its
      // packed address is genuine: replaying one account's binding onto another leaves the owner unreachable rather
      // than silently bound to someone else's inbox.
      for (const forged of [
        await buildXmtpBinding(fixture.xmtp, chainId, zeroAddress),
        await buildXmtpBinding(fixture.xmtp, chainId + 1, fixture.owner),
      ]) {
        expect(sliceHex(forged, 1, 21)).toBe(fixture.xmtp.address.toLowerCase());
        const misrecovered = await recoverMessageAddress({
          message: xmtpBindingMessage(chainId, fixture.owner),
          signature: sliceHex(forged, 21),
        });
        expect(misrecovered).not.toBe(fixture.xmtp.address);
        expect(misrecovered).not.toBe(packedXmtpAddress);
      }

      // The funds moved as the committed routing said: fee to the allowlisted beneficiary, remainder bridged.
      expect(await portal.token.read.balanceOf([FEE_BENEFICIARY])).toBe(REGISTRATION_FEE);
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(0n);
      expect(sweep.amount).toBe(REGISTRATION_DEPOSIT - REGISTRATION_FEE - depositFee);
    },
    TIMEOUT,
  );

  it(
    'never registers a name when the binding signature does not authorize the write',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      // Everything the SIPA address commits to is the owner's; only the uncommitted binding authorization is forged.
      const attacker = privateKeyToAccount(generatePrivateKey());
      const fixture = await prepareRegistration({
        name: 'namehash(mallory.oxide.eth)',
        xmtp: privateKeyToAccount(generatePrivateKey()),
        bindingSigner: attacker,
      });
      await fundAndBroadcast(fixture);

      // Deploy the clone so the sweep can be simulated directly: this is the tx the relayer keeps failing to send, and
      // the postcondition on the stored binding is what rejects it.
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: sipaFactory,
          abi: SIPAFactoryAbi,
          functionName: 'deploySIPA',
          args: [
            registrationImplementation.toString() as Address,
            fixture.intentHash,
            recoveryAddress.toString() as Address,
            rollupVersion,
            portal.pool.address.toString() as Address,
            depositFeeStore.toString() as Address,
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
          args: [
            portal.token.address,
            l1Client.account.address,
            depositSubsidyManager.toString() as Address,
            fixture.intentData,
            fixture.proofs,
          ],
        }),
      ).rejects.toThrow(/RegistrationController__BindingNotStored/);

      // The relayer evaluated the target and could not sweep it; two passes rule out a single unlucky poll.
      const checkedAt = async () => {
        relayer.assertHealthy();
        const target = EthAddress.fromString(fixture.sipa);
        const pending = (await relayer.store.listPendingSIPASweeps()).find(row => row.sipa.equals(target));
        return pending?.lastCheckedAt?.getTime();
      };
      const firstCheck = await retryUntil(checkedAt, 'relayer evaluated the forged registration', 120, 1);
      await retryUntil(
        async () => {
          const at = await checkedAt();
          return at !== undefined && at > firstCheck ? at : undefined;
        },
        'relayer retried the forged registration',
        120,
        1,
      );

      // Nothing settled: no name, no account, no binding, and the deposit is still sitting in the SIPA.
      expect(await readUserAddress(publicClient, nameRegistry, fixture.nameHash)).toBe(zeroAddress);
      await expectNoContractCode(l1Client, fixture.owner);
      expect(await getSipaSweeps(publicClient, fixture.sipa)).toEqual([]);
      expect(await readSipaSwept(publicClient, fixture.sipa)).toBe(false);
      expect(await portal.token.read.balanceOf([fixture.sipa])).toBe(REGISTRATION_DEPOSIT);
      // The successful registration above is untouched by the failed one.
      expect(await portal.token.read.balanceOf([FEE_BENEFICIARY])).toBe(REGISTRATION_FEE);
    },
    TIMEOUT,
  );
});
