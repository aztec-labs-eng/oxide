import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { TxReceipt } from '@aztec-labs/stdlib/tx';

import {
  AccountMetadataRegistryAbi,
  CANONICAL_ENTRY_POINT_V08,
  EntryPointAbi,
  MintableTokenAbi,
  MintableTokenBytecode,
  MockCurve3PoolAbi,
  MockCurve3PoolBytecode,
  NamePortalAbi,
  type PackedUserOperation,
  type R1PublicKeyArg,
  type UserRecordArg,
  buildR1InstallUserOp,
  deployNamePortal,
  deployOxideAccountFactory,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeSetUserRecord,
  getAuthKeys,
  getUserOpHash,
  getUserRecord,
  handleOps,
  packU128LimbsToBytes32,
  readAccountMetadataRegistry,
  setUserRecord,
  signK1UserOpHash,
} from '@oxide/l1-contracts';
import {
  CheckAdapterAbi,
  CheckAdapterBytecode,
  CurveAdapterAbi,
  CurveAdapterBytecode,
  MultiStepExecutorAbi,
  MultiStepExecutorBytecode,
  UserOpAdapterAbi,
  UserOpAdapterBytecode,
} from '@oxide/l1-contracts/artifacts.js';
import { adapters, withdrawalRoute } from '@oxide/l1-contracts/multi_step/index.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { buildMultiStepWithdrawal } from '@oxide/oxide-client/executors/multi_step_withdrawal.js';
import { recordUpdateCalls } from '@oxide/oxide-client/record_update.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToBigInt,
  createPublicClient,
  getContract,
  http,
  zeroHash,
} from 'viem';

import { SECP256K1_G, deployNamedAccount } from './test_utils/deposit/identity_sweeps.js';
import { deployCanonicalEntryPoint } from './test_utils/l1/entry_point.js';
import { deploy, getL1RpcUrl, waitForL1 } from './test_utils/l1/l1.js';
import { passkeySignature } from './test_utils/l1/smart_account.js';
import { DOMAIN_OWNER } from './test_utils/migration/metadata_migration.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import { type WithdrawalRelayer, depositToAlice, startWithdrawalRelayer } from './test_utils/withdrawal_relayer.js';
import { P256_N, hashToScalar, privateR1KeyToPublicKey } from './utils.js';

const TIMEOUT = 600_000;

const AMOUNT = 1_000n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
// The relayer's payout. It clears the gas-priced `minPayout` at the stubbed 2000 USD/ETH feed.
const RELAYER_TIP = 100n * 10n ** 18n;
const FEE_POOL_CUT = 5n * 10n ** 18n;
const CAROL_DAI = 20n * 10n ** 18n;
const REMAINDER = AMOUNT - PROVER_TIP - RELAYER_TIP - FEE_POOL_CUT - CAROL_DAI;
/** 0.99 USDT per DAI, scaled from DAI's 18 decimals to USDT's 6. */
const USDT_RATE = 99n * 10n ** 4n;
const USDT_OUT = (REMAINDER * USDT_RATE) / 10n ** 18n;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 6n;
/** The amount of a withdrawal that routes no token: the tips, so nothing remains. */
const TIPS = PROVER_TIP + RELAYER_TIP;
const PASSKEY_A = hashToScalar('multi-step-passkey-a', P256_N);
const PASSKEY_B = hashToScalar('multi-step-passkey-b', P256_N);
/** The rollup's L1 has no P256 precompile, so the verification runs P256 in Solidity. */
const USER_OP_GAS = 400_000n;

const BOB = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const CAROL = EthAddress.fromString(`0x${'ca201'.padStart(40, '0')}`);
const FEE_POOL = EthAddress.fromString(`0x${'fee'.padStart(40, '0')}`);
const RECOVERY_ACCOUNT = EthAddress.fromString(`0x${'5afe'.padStart(40, '0')}`);

describe('e2e_multi_step_withdrawal', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let newL2Address: AztecAddress;
  let l1Client: ExtendedViemWalletClient;
  let publicClient: PublicClient;
  let dai: Address;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice, newL2Address] = rollupSetup.context.accounts;
    ({ l1Client } = rollupSetup.context.deployL1ContractsValues);
    publicClient = createPublicClient({
      chain: l1Client.chain,
      transport: http(getL1RpcUrl(rollupSetup)),
      ccipRead: false,
    });
    // The tests deposit `AMOUNT`, then `TIPS`.
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: AMOUNT + TIPS });
    dai = portal.token.address;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'finalizes a multi-step withdrawal through the relayer, swapping the remainder on Curve',
    async () => {
      const l1 = await deployExecutorAndCurvePool();
      const { contract: broadcaster } = await BroadcasterContract.deploy(rollupSetup.context.wallet).send({
        from: alice,
      });
      const relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
      try {
        await depositToAlice(rollupSetup, portal, AMOUNT);

        // Alice wants a fixed amount of DAI for Carol, and the rest swapped to USDT on Curve for Bob.
        const compiledRoute = withdrawalRoute({ token: dai })
          .fixed(CAROL_DAI, lane => lane.to(CAROL.toString()))
          .remainder(lane =>
            lane
              .step(l1.steps.curve.exchange({ pool: l1.pool, from: dai, to: l1.usdt.address, minOut: USDT_OUT }))
              .to(BOB.toString()),
          );
        const { operation } = buildMultiStepWithdrawal({
          from: alice,
          executor: EthAddress.fromString(l1.executor),
          amount: AMOUNT,
          proverTip: PROVER_TIP,
          relayerTip: RELAYER_TIP,
          feePoolCut: { amount: FEE_POOL_CUT, beneficiary: FEE_POOL },
          compiledRoute,
          recoveryAccount: RECOVERY_ACCOUNT,
          finalizationRequestBroadcastParams: {
            broadcaster,
            portal: portal.portal.address,
            payoutToken: EthAddress.fromString(dai),
          },
        });
        // One L2 tx initiates the withdrawal and broadcasts its finalization request.
        const { receipt, withdrawals } = await portal.prebuiltOps(operation).submit(alice);
        const { operationId } = withdrawals[0].finalizationRequest!;

        await waitForRelayerToFinalize(relayer, operationId, receipt);
        await assertEveryoneWasPaid(l1, relayer);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'finalizes a multi-step withdrawal of the tips that adds a passkey to the OxideAccount of Alice and repoints its record',
    async () => {
      const l1 = await deployExecutorAndUserOpAdapters();
      const named = await deployNamedAccountWithPasskeyA();
      const { account, registry } = named;
      const { contract: broadcaster } = await BroadcasterContract.deploy(rollupSetup.context.wallet).send({
        from: alice,
      });
      const relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
      try {
        const portalBalanceBefore = await portal.getPortalBalance();
        await depositToAlice(rollupSetup, portal, TIPS);

        // Passkey A signs the op, and the route checks the record after it.
        const keyB = privateR1KeyToPublicKey(PASSKEY_B);
        const newRecord: UserRecordArg = { ...named.record, l2Address: newL2Address.toString() as Hex };
        const recordRead = {
          address: registry,
          abi: AccountMetadataRegistryAbi,
          functionName: 'getUserRecord',
          args: [account],
        } as const;
        const op = await addKeyAndRepointOp(named, keyB, newRecord);
        const compiledRoute = withdrawalRoute({ token: dai })
          .call(lane => lane.step(l1.steps.userOp.handle(op)).end(l1.steps.check.holds(recordRead, newRecord)))
          .noRemainder();
        const { operation } = buildMultiStepWithdrawal({
          from: alice,
          executor: EthAddress.fromString(l1.executor),
          amount: TIPS,
          proverTip: PROVER_TIP,
          relayerTip: RELAYER_TIP,
          feePoolCut: { amount: 0n, beneficiary: FEE_POOL },
          compiledRoute,
          recoveryAccount: RECOVERY_ACCOUNT,
          finalizationRequestBroadcastParams: {
            broadcaster,
            portal: portal.portal.address,
            payoutToken: EthAddress.fromString(dai),
          },
        });
        const { receipt, withdrawals } = await portal.prebuiltOps(operation).submit(alice);
        const { operationId } = withdrawals[0].finalizationRequest!;

        await waitForRelayerToFinalize(relayer, operationId, receipt);
        await assertKeyAddedAndNoTokenLeft(l1, account, op.nonce, keyB, portalBalanceBefore);
        await assertRecordRepointed(named, newRecord);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );

  /** The executor, the Curve adapter, and a funded 3pool that sells USDT at `USDT_RATE`. */
  async function deployExecutorAndCurvePool() {
    const executor = await deploy(l1Client, MultiStepExecutorAbi, MultiStepExecutorBytecode);
    const curveAdapter = await deploy(l1Client, CurveAdapterAbi, CurveAdapterBytecode);
    const usdc = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, ['Mock USDC', 'mUSDC', 6]);
    const usdtAddress = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, ['Mock USDT', 'mUSDT', 6]);
    const coins = [dai, usdc, usdtAddress] as const;
    const threePool = await deployMockCurve3Pool(l1Client, {
      coins,
      out: usdtAddress,
      rate: USDT_RATE,
      liquidity: POOL_LIQUIDITY,
    });
    return {
      executor,
      curveAdapter,
      steps: adapters({ chainId: BigInt(l1Client.chain.id), configs: { curve: { address: curveAdapter } } }),
      pool: { address: threePool, coins },
      usdt: getContract({ address: usdtAddress, abi: MintableTokenAbi, client: l1Client }),
    };
  }
  type L1Side = Awaited<ReturnType<typeof deployExecutorAndCurvePool>>;

  /** The executor, the user operation adapter and the check adapter. */
  async function deployExecutorAndUserOpAdapters() {
    const executor = await deploy(l1Client, MultiStepExecutorAbi, MultiStepExecutorBytecode);
    const userOpAdapter = await deploy(l1Client, UserOpAdapterAbi, UserOpAdapterBytecode);
    const checkAdapter = await deploy(l1Client, CheckAdapterAbi, CheckAdapterBytecode);
    return {
      executor,
      userOpAdapter,
      steps: adapters({
        chainId: BigInt(l1Client.chain.id),
        configs: { userOp: { address: userOpAdapter }, check: { address: checkAdapter } },
      }),
    };
  }
  type L1UserOpSide = Awaited<ReturnType<typeof deployExecutorAndUserOpAdapters>>;

  /** The canonical EntryPoint, the name portal and a named OxideAccount with passkey A whose record points to Alice. */
  async function deployNamedAccountWithPasskeyA() {
    const { l1ContractAddresses, rollupVersion } = rollupSetup.context.deployL1ContractsValues;
    await deployCanonicalEntryPoint(l1Client, publicClient);
    const accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
    const nameRegistry = rollupSetup.nameRegistry.toString() as Address;
    const registry = await readAccountMetadataRegistry(publicClient, nameRegistry);
    const namePortal = await deployNamePortal(
      l1Client,
      publicClient,
      nameRegistry,
      l1ContractAddresses.registryAddress.toString() as Address,
      accountFactory,
    );
    const { bootstrap, owner: account } = await deployNamedAccount(l1Client, publicClient, {
      contracts: {
        nameRegistry,
        accountMetadataRegistry: registry,
        registrationSIPAFactory: rollupSetup.registrationSIPAFactory.toString() as Address,
        accountFactory,
      },
      domainOwner: DOMAIN_OWNER,
      nonce: 0n,
      name: 'multistep.oxide.eth',
    });
    const install = buildR1InstallUserOp(account, 0n, [{ key: privateR1KeyToPublicKey(PASSKEY_A), metadata: '0x' }]);
    const installHash = await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, install);
    install.signature = await signK1UserOpHash(bootstrap, installHash);
    await handleOps(l1Client, publicClient, CANONICAL_ENTRY_POINT_V08, [install], l1Client.account.address, {
      waitForReceipt: true,
    });
    const record: UserRecordArg = {
      l2Address: alice.toString() as Hex,
      rollupVersion: BigInt(rollupVersion),
      publicKey: SECP256K1_G,
      resolverOperator: l1Client.account.address,
    };
    await setUserRecord(l1Client, publicClient, registry, account, record);
    return { account, registry, namePortal, record };
  }
  type NamedAccount = Awaited<ReturnType<typeof deployNamedAccountWithPasskeyA>>;

  /** An op, signed by passkey A, that adds `key` and points the record of the account to `newRecord`. */
  async function addKeyAndRepointOp(
    { account, registry, namePortal }: NamedAccount,
    key: R1PublicKeyArg,
    newRecord: UserRecordArg,
  ) {
    const op: PackedUserOperation = {
      sender: account,
      // Sequence 0 on a random key, so the ops of the account on key 0 do not consume it.
      nonce: bytesToBigInt(crypto.getRandomValues(new Uint8Array(24))) << 64n,
      initCode: '0x',
      callData: encodeExecuteBatch([
        { target: account, value: 0n, data: encodeAddAuthKey(key, '0x') },
        ...recordUpdateCalls({
          owner: account,
          metadataRegistry: registry,
          writeData: encodeSetUserRecord(account, newRecord),
          namePortal,
          namePortalRecipient: newRecord.l2Address,
          rollupVersion: newRecord.rollupVersion,
        }),
      ]),
      accountGasLimits: packU128LimbsToBytes32(USER_OP_GAS, USER_OP_GAS),
      preVerificationGas: 0n,
      gasFees: zeroHash,
      paymasterAndData: '0x',
      signature: '0x',
    };
    const opHash = await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, op);
    op.signature = passkeySignature(PASSKEY_A, opHash);
    return op;
  }

  /** The relayer holds the request until the Outbox carries the message, then finalizes it. */
  async function waitForRelayerToFinalize(relayer: WithdrawalRelayer, operationId: Hex, receipt: TxReceipt) {
    const discovered = await relayer.waitForOperation(operationId);
    expect(discovered.target.equals(portal.portal.address)).toBe(true);
    expect(discovered.condition).toEqual(L1OperationCondition.messageInOutbox());
    expect(discovered.status).toBe('waiting');
    logger.info('Waiting for the initiation to prove');
    await rollupSetup.waitForReceiptProven(receipt);
    await relayer.waitForOperation(operationId, row => row.status === 'executed');
  }

  /** The tip, the fee pool cut, Carol's DAI and Bob's USDT were paid, and nothing stayed behind. */
  async function assertEveryoneWasPaid({ executor, curveAdapter, usdt }: L1Side, relayer: WithdrawalRelayer) {
    expect(await portal.getPublicTokenBalance(relayer.relayer)).toBe(RELAYER_TIP);
    expect(await portal.getPublicTokenBalance(FEE_POOL)).toBe(FEE_POOL_CUT);
    expect(await portal.getPublicTokenBalance(CAROL)).toBe(CAROL_DAI);
    expect(await usdt.read.balanceOf([BOB.toString()])).toBe(USDT_OUT);
    expect(await portal.getPublicTokenBalance(BOB)).toBe(0n);
    expect(await portal.getPublicTokenBalance(EthAddress.fromString(executor))).toBe(0n);
    expect(await portal.getPublicTokenBalance(EthAddress.fromString(curveAdapter))).toBe(0n);
    expect(await portal.getPublicTokenBalance(relayer.executor)).toBe(0n);
    expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
  }

  /** The account got key B and no token, the op's nonce key advanced, key 0 did not, and only the prover tip stayed. */
  async function assertKeyAddedAndNoTokenLeft(
    { executor, userOpAdapter }: L1UserOpSide,
    account: Address,
    nonce: bigint,
    keyB: R1PublicKeyArg,
    portalBalanceBefore: bigint,
  ) {
    expect(await portal.getPublicTokenBalance(EthAddress.fromString(account))).toBe(0n);
    const keys = await getAuthKeys(publicClient, account);
    expect(keys.map(({ key }) => key)).toEqual([privateR1KeyToPublicKey(PASSKEY_A), keyB]);
    const entryPoint = getContract({ address: CANONICAL_ENTRY_POINT_V08, abi: EntryPointAbi, client: publicClient });
    expect(await entryPoint.read.getNonce([account, nonce >> 64n])).toBe(nonce + 1n);
    // The install op took the first nonce of key 0.
    expect(await entryPoint.read.getNonce([account, 0n])).toBe(1n);
    expect(await portal.getPublicTokenBalance(EthAddress.fromString(executor))).toBe(0n);
    expect(await portal.getPublicTokenBalance(EthAddress.fromString(userOpAdapter))).toBe(0n);
    expect(await portal.getPortalBalance()).toBe(portalBalanceBefore + PROVER_TIP);
  }

  /** The record is `newRecord`, and the name portal notified its L2 address once. */
  async function assertRecordRepointed({ account, registry, namePortal }: NamedAccount, newRecord: UserRecordArg) {
    expect(await getUserRecord(publicClient, registry, account)).toEqual(newRecord);
    const notified = await getContract({
      address: namePortal,
      abi: NamePortalAbi,
      client: publicClient,
    }).getEvents.NameNotified({ user: account }, { fromBlock: 0n });
    expect(notified.map(({ args }) => [args.l2Recipient, args.rollupVersion])).toEqual([
      [newRecord.l2Address, newRecord.rollupVersion],
    ]);
  }
});

/** Deploys a 3pool of `coins` that sells `out`, a mintable token, at `rate` per 1e18 of input, funded with `liquidity`. */
async function deployMockCurve3Pool(
  l1Client: ExtendedViemWalletClient,
  p: { coins: readonly [Address, Address, Address]; out: Address; rate: bigint; liquidity: bigint },
): Promise<Address> {
  const pool = await deploy(l1Client, MockCurve3PoolAbi, MockCurve3PoolBytecode);
  const out = getContract({ address: p.out, abi: MintableTokenAbi, client: l1Client });
  const poolContract = getContract({ address: pool, abi: MockCurve3PoolAbi, client: l1Client });
  const mintTx = await out.write.mint([pool, p.liquidity]);
  await waitForL1(l1Client, mintTx);
  const setCoinsTx = await poolContract.write.setCoins([...p.coins]);
  await waitForL1(l1Client, setCoinsTx);
  const setRateTx = await poolContract.write.setRate([p.out, p.rate]);
  await waitForL1(l1Client, setRateTx);
  return pool;
}
