import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import {
  type Call,
  DepositFeeStoreAbi,
  DepositSubsidyManagerAbi,
  DepositSubsidyManagerBytecode,
  EntryPointAbi,
  OxidePortalAbi,
  type PackedUserOperation,
  buildNameClaimTypedData,
  buildUserOp,
  deployContract,
  deployDepositFeeStore,
  deployEntryPoint,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployRegistrationController,
  encodeAccountInitCode,
  encodeAddAuthKey,
  encodeErc20Approve,
  encodeExecuteBatch,
  encodeOxidePaymasterData,
  encodeRegisterAndDeposit,
  encodeSetData,
  fundPaymaster,
  getAccountData,
  getAccountNonce,
  getAuthKeys,
  getPaymasterHash,
  getUser,
  getUserOpHash,
  handleOps,
  packPaymasterAndData,
  predictAccountAddressLocally,
  readRegistrationController,
  readRegistrationTerms,
  setRegistrationController,
  signK1UserOpHash,
} from '@oxide/l1-contracts';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  type Hex,
  createPublicClient,
  custom,
  keccak256,
  parseEther,
  parseEventLogs,
  stringToHex,
  toBytes,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { USER_PUBLIC_KEY } from './test_utils/name_resolution.js';
import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';
import { hashToScalar, privateR1KeyToPublicKey } from './utils.js';

const TIMEOUT = 600_000;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

// The account pins `entryPoint()` to the canonical v0.8 address, so the EntryPoint must live there.
const CANONICAL_ENTRY_POINT = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108' as Address;

// Keys that only ever sign off-chain (UserOps / sponsorships) — they never need L1 funds.
const BOOTSTRAP_PRIVATE_KEY = `0x${'ab'.repeat(32)}` as Hex;
const SPONSOR_PRIVATE_KEY = `0x${'cd'.repeat(32)}` as Hex;

const REGISTRATION_MIN = 10n * 10n ** 18n;
const REGISTRATION_FEE = 1n * 10n ** 18n;
const FUNDING = 25n * 10n ** 18n;

const NAME_HASH = keccak256(toBytes('namehash(registrant.oxide.eth)'));
const RECIPIENT_COMMITMENT = keccak256(toBytes('registration-recipient-commitment'));
const USER_L2_ADDRESS = keccak256(toBytes('registration-user-l2-address'));

/**
 * Registration by deposit through the deployed env: real rollup, real Pool + OxidePortal deposit rail, the
 * `RegistrationController` pointed at by the suite's AccountRegistry, and the real `EntryPoint.handleOps` driven
 * directly (no external bundler). The user's only on-chain act is funding the predicted account address with the
 * fee token; one sponsored UserOp then deploys the account, registers the name, pays the fee, bridges the
 * remainder, installs the first r1 key, and writes account data.
 */
describe('e2e_registration_by_deposit', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    portal = await new PortalFactory(rollupSetup).deployPortal();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'registers, deposits, and installs the first r1 key in one sponsored UserOp',
    async () => {
      const { l1Client, rollupVersion } = rollupSetup.context.deployL1ContractsValues;
      const registry = rollupSetup.accountRegistry.toString() as Address;
      const bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
      const sponsor = privateKeyToAccount(SPONSOR_PRIVATE_KEY);
      // The direct-write account: deploys the stack, bundles the op, and — as the registry's deploy-time
      // domainOwner — signs NameClaims and re-points the registration controller.
      const operator = l1Client.account;
      // The typed helpers want a plain `PublicClient`; wrap the same transport.
      const publicClient = createPublicClient({
        chain: l1Client.chain,
        transport: custom(l1Client.transport),
        ccipRead: false,
      });

      // The canonical EntryPoint, relocated to the address the account implementation pins. The EntryPoint's
      // SenderCreator (which runs `initCode`) only accepts calls from the EntryPoint address baked into it at
      // construction, so that immutable is patched too.
      const deployedEntryPoint = await deployEntryPoint(l1Client, publicClient);
      const runtime = await l1Client.getCode({ address: deployedEntryPoint });
      await l1Client.request({ method: 'anvil_setCode' as any, params: [CANONICAL_ENTRY_POINT, runtime] as any });
      const senderCreator = (await l1Client.readContract({
        address: deployedEntryPoint,
        abi: EntryPointAbi,
        functionName: 'senderCreator',
      } as any)) as Address;
      const scRuntime = (await l1Client.getCode({ address: senderCreator }))!;
      const patched = scRuntime
        .split(deployedEntryPoint.slice(2).toLowerCase())
        .join(CANONICAL_ENTRY_POINT.slice(2).toLowerCase());
      await l1Client.request({ method: 'anvil_setCode' as any, params: [senderCreator, patched] as any });

      // The ERC-4337 stack + the registration stack, wired the way the deploy steps wire them: the FPC funder is
      // the fee recipient, and the controller carries a dedicated never-funded subsidy manager.
      const accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
      const paymaster = await deployOxidePaymaster(
        l1Client,
        publicClient,
        CANONICAL_ENTRY_POINT,
        sponsor.address,
        operator.address,
      );
      await fundPaymaster(l1Client, publicClient, paymaster, parseEther('10'));
      const depositFeeStore = await deployDepositFeeStore(l1Client);
      const dedicatedSubsidyManager = await deployContract(
        l1Client,
        publicClient,
        DepositSubsidyManagerAbi as any,
        DepositSubsidyManagerBytecode,
        [operator.address, portal.portal.address.toString(), rollupSetup.priceFeed.toString()],
      );
      const feeRecipient = portal.fpcFunderAddress.toString() as Address;
      const controller = await deployRegistrationController(l1Client, publicClient, {
        accountRegistry: registry,
        pool: portal.pool.address.toString() as Address,
        feeToken: portal.token.address,
        registrationMin: REGISTRATION_MIN,
        registrationFee: REGISTRATION_FEE,
        subsidyManager: dedicatedSubsidyManager,
        depositFeeStore: depositFeeStore.toString() as Address,
        feeRecipient,
      });
      await setRegistrationController(l1Client, publicClient, registry, controller);
      expect((await readRegistrationController(publicClient, registry)).toLowerCase()).toBe(controller.toLowerCase());
      const terms = await readRegistrationTerms(publicClient, controller);
      expect(terms.registrationMin).toBe(REGISTRATION_MIN);
      expect(terms.registrationFee).toBe(REGISTRATION_FEE);
      const depositFee = (await publicClient.readContract({
        address: depositFeeStore.toString() as Address,
        abi: DepositFeeStoreAbi,
        functionName: 'depositFee',
        args: [portal.token.address],
      } as any)) as bigint;

      // The user's only on-chain act: fund the predicted account address with the fee token.
      const account = predictAccountAddressLocally(accountFactory, bootstrap.address);
      await l1Client.waitForTransactionReceipt({ hash: await portal.token.write.mint([account, FUNDING]) });

      // The domain owner authorizes the name for the predicted account — owner-binding rides the NameClaim.
      const domainNonce = 1n;
      const deadline = (await l1Client.getBlock()).timestamp + 86_400n;
      const domainAuth = {
        nonce: domainNonce,
        deadline,
        signature: await l1Client.signTypedData({
          account: operator,
          ...buildNameClaimTypedData({
            chainId: BigInt(l1Client.chain.id),
            accountRegistry: registry,
            nameHash: NAME_HASH,
            userAddress: account,
            nonce: domainNonce,
            deadline,
          }),
        } as any),
      };

      const record = {
        nameHash: NAME_HASH,
        l2Address: USER_L2_ADDRESS,
        rollupVersion: BigInt(rollupVersion),
        publicKey: USER_PUBLIC_KEY.toCoordinates(),
        resolver: operator.address,
        recipientCommitment: RECIPIENT_COMMITMENT,
      };
      const r1Key = privateR1KeyToPublicKey(hashToScalar('registration-r1', P256_N));
      const xmtpKey = keccak256(toBytes('xmtp'));
      const xmtpValue = stringToHex('registrant.xmtp.example');
      const calls: Call[] = [
        { target: portal.token.address, value: 0n, data: encodeErc20Approve(controller, FUNDING) },
        { target: controller, value: 0n, data: encodeRegisterAndDeposit(FUNDING, record, domainAuth) },
        { target: account, value: 0n, data: encodeAddAuthKey(r1Key, stringToHex('passkey:registrant')) },
        { target: account, value: 0n, data: encodeSetData(xmtpKey, xmtpValue) },
      ];

      // Build the sponsored op: sponsor signs the paymaster hash, the bootstrap k1 signs the full userOpHash.
      const validUntil = 0n;
      const validAfter = 0n;
      const pmGas = { ver: 150_000n, post: 50_000n };
      const userOp: PackedUserOperation = buildUserOp({
        sender: account,
        nonce: await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT, account),
        callData: encodeExecuteBatch(calls),
        initCode: encodeAccountInitCode(accountFactory, bootstrap.address),
        gas: { verificationGasLimit: 500_000n, callGasLimit: 2_000_000n },
        paymasterAndData: packPaymasterAndData(
          paymaster,
          pmGas.ver,
          pmGas.post,
          encodeOxidePaymasterData(validUntil, validAfter),
        ),
      });
      const sponsorSig = await sponsor.signMessage({
        message: { raw: await getPaymasterHash(publicClient, paymaster, userOp, validUntil, validAfter) },
      });
      userOp.paymasterAndData = packPaymasterAndData(
        paymaster,
        pmGas.ver,
        pmGas.post,
        encodeOxidePaymasterData(validUntil, validAfter, sponsorSig),
      );
      userOp.signature = await signK1UserOpHash(
        bootstrap,
        await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT, userOp),
      );

      logger.info(`Submitting the signup op for account ${account}`);
      const portalBefore = await portal.token.read.balanceOf([portal.portal.address.toString()]);
      const { receipt } = await handleOps(l1Client, publicClient, CANONICAL_ENTRY_POINT, [userOp], operator.address, {
        waitForReceipt: true,
      });

      // Account deployed, record complete, NameClaim nonce burned.
      expect(await l1Client.getCode({ address: account })).toBeDefined();
      const user = await getUser(publicClient, registry, account);
      expect(user.nameHash).toBe(NAME_HASH);
      expect(user.l2Address).toBe(USER_L2_ADDRESS);
      expect(user.rollupVersion).toBe(BigInt(rollupVersion));
      expect(user.resolver.toLowerCase()).toBe(operator.address.toLowerCase());

      // Fee split: the registration fee plus the pool's deposit fee land at the FPC funder; the remainder
      // bridged through the portal, credited to the recipient commitment.
      expect(await portal.token.read.balanceOf([feeRecipient])).toBe(REGISTRATION_FEE + depositFee);
      const bridged = FUNDING - REGISTRATION_FEE - depositFee;
      expect((await portal.token.read.balanceOf([portal.portal.address.toString()])) - portalBefore).toBe(bridged);
      expect(await portal.token.read.balanceOf([account])).toBe(0n);
      const deposits = parseEventLogs({
        abi: OxidePortalAbi,
        logs: receipt!.logs,
        eventName: 'Deposit',
      }) as unknown as { args: { recipientCommitment: Hex; amount: bigint } }[];
      expect(deposits).toHaveLength(1);
      expect(deposits[0].args.recipientCommitment).toBe(RECIPIENT_COMMITMENT);
      expect(deposits[0].args.amount).toBe(bridged);

      // The rest of the batch ran: first r1 key installed (bootstrap retired), account data written.
      const authKeys = await getAuthKeys(publicClient, account);
      expect(authKeys).toHaveLength(1);
      expect(authKeys[0].key.qx).toBe(r1Key.qx);
      expect(await getAccountData(publicClient, account, xmtpKey)).toBe(xmtpValue);
    },
    TIMEOUT,
  );
});
