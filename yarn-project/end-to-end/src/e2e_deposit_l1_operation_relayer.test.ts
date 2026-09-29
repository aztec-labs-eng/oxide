import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';

import { SIPAAbi, SipaIntent, buildSipaDeployAndSweepOperation } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, createPublicClient, getContract, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  type DeployedDepositL1,
  deployDepositL1,
  depositToken,
  findSweepReceipts,
  prepareSipa as prepareSipaFor,
} from './test_utils/deposit/deposit_l1.js';
import { FLOOR_CLEARING_ETH_USD, setEthUsdPrice, setNextL1BaseFee } from './test_utils/l1/gas.js';
import {
  expectContractCode,
  expectNoContractCode,
  getL1PrivateKey,
  getL1RpcUrl,
  waitForL1,
} from './test_utils/l1/l1.js';
import { FEED_DECIMALS } from './test_utils/l1/price_feed_stub.js';
import { RelayerHarness, relayerDeploymentAt } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;
const TOKEN_MINT_AMOUNT = 10n * 10n ** 18n;
const DEPOSIT_AMOUNT = 10n ** 18n;
// SUBSIDY_MIN_PROFIT equals the store fee — the largest value the deposit subsidy's farming gate quotes for — so the
// profit and fee legs cancel and the subsidy is exactly the priced gas leg. The max cap and budget are generous
// so neither binds.
const SUBSIDY_MIN_PROFIT = 25n * 10n ** 16n;
const SUBSIDY_MAX = 100n * 10n ** 18n;
/**
 * The base fee the sweep is priced at. Anvil lowers the base fee towards zero across this suite's near-empty blocks,
 * and a sweep mined there draws a gas leg too small to read a subsidy figure back out of. One gwei is the regime the
 * subsidy model is written for.
 */
const SWEEP_BASE_FEE_WEI = 10n ** 9n;
const SUBSIDY_BUDGET = 100n * 10n ** 18n;
const TOKEN_DECIMALS = 18n;
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';

// TODO(benesjan): rename this test - it being relayed as l1 operation is no longer relevant as it's the only flow
describe('e2e_deposit_l1_operation_relayer', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;

  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let readL1RpcUrl: string;
  let l1: DeployedDepositL1;
  let broadcaster: BroadcasterContract;
  let recipient: AztecAddress;
  let recoveryCommitment: Fr;
  let implementation: EthAddress;
  let rollupVersion: bigint;
  let l1PublicClient: PublicClient;
  let token: ReturnType<typeof depositToken>;
  let relayer: RelayerHarness;
  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    const { l1ContractAddresses } = deployL1ContractsValues;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    l1Client = deployL1ContractsValues.l1Client;
    readL1RpcUrl = getL1RpcUrl(rollupSetup);
    l1PublicClient = createPublicClient({ chain: foundry, transport: http(readL1RpcUrl), ccipRead: false });
    recipient = accounts[1];
    recoveryCommitment = deriveRecoveryCommitment(Fr.random(), EthAddress.fromString(l1Client.account.address));

    await deployMulticall3(l1Client, logger);
    await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);

    broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

    l1 = await deployDepositL1(l1Client, {
      l1RpcUrl: readL1RpcUrl,
      broadcaster: broadcaster.address.toField(),
      priceFeed: rollupSetup.priceFeed,
      aztec: {
        registry: l1ContractAddresses.registryAddress.toString() as Address,
        rollupVersion,
      },
      mintAmount: TOKEN_MINT_AMOUNT,
      subsidy: {
        approximateMinProfit: SUBSIDY_MIN_PROFIT,
        max: SUBSIDY_MAX,
        minFee: SUBSIDY_MIN_PROFIT,
        minCreditedAmount: 0n,
        overheadGas: 0n,
      },
      subsidyBudget: SUBSIDY_BUDGET,
    });
    token = depositToken(l1Client, l1.token);
    implementation = EthAddress.fromString(l1.depositSIPAImplementation);

    // The production fee clears the relayer's floor at this price, and the subsidy prices its gas leg with it.
    await setEthUsdPrice(rollupSetup, FLOOR_CLEARING_ETH_USD);
    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-relayer-deposit-l1-op-e2e-',
      relayerPrivateKey,
      deployment: relayerDeploymentAt(l1.portal, rollupSetup, {
        token: l1.token,
        nameRegistry: l1.nameRegistry,
        accountMetadataRegistry: l1.accountMetadataRegistry,
        sipaFactory: l1.sipaFactory,
        broadcaster: broadcaster.address.toString(),
        depositSubsidy: l1.depositSubsidy,
        operationExecutor: l1.operationExecutor,
      }),
      // Real TeeSigner is needed only for withdrawals so we just pass in a mock.
      teeSigner: LocalTeeSigner.random({
        l1Portal: EthAddress.fromString(l1.portal),
        l1ChainId: BigInt(l1Client.chain.id),
        l2Portal: AztecAddress.ZERO,
        rollupVersion,
      }),
      config: {
        readL1RpcUrl,
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
        disableSubmission: false,
        // The production profit policy: the fee and the subsidy have to cover the relayer's own gas.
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

  const prepareSipa = () => prepareSipaFor(l1PublicClient, l1, { recipient, recoveryCommitment, rollupVersion });

  /** Fund a SIPA the way a sender does, with the basefee pinned back up to the regime the subsidy is priced in. */
  const fundSipa = async (sipa: Address) => {
    await setNextL1BaseFee(rollupSetup, SWEEP_BASE_FEE_WEI);
    await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
  };

  /** The receipts of the executor transactions that swept `sipa`. */
  const findSweepReceipt = (sipa: Address) => {
    relayer.assertHealthy();
    return findSweepReceipts(l1Client, l1.token, sipa);
  };

  it(
    'sweeps a broadcast SIPA through the executor and pays the relayer the fee plus the subsidy',
    async () => {
      const { sipa, intentHash, intentData } = await prepareSipa();
      await expectNoContractCode(l1Client, sipa);
      await fundSipa(sipa);

      const operation = buildSipaDeployAndSweepOperation({
        sipa,
        sipaFactory: l1.sipaFactory,
        intent: SipaIntent.Deposit,
        deployArgs: {
          implementation: implementation.toString() as Address,
          intentHash,
          recoveryCommitment: recoveryCommitment.toString() as Hex,
          rollupVersion,
          resweepable: true,
        },
        sweepArgs: { token: l1.token, relayer: l1.operationExecutor, intentData, proofs: '0x' },
        depositSubsidy: l1.depositSubsidy,
        payoutToken: l1.token,
        condition: L1OperationCondition.immediate(),
      });
      await broadcastL1Operation(broadcaster, operation).send({ from: recipient });

      const discovered = await relayer.waitForOperation(computeL1OperationId(operation));
      expect(discovered.target.toString().toLowerCase()).toBe(l1.depositSubsidy.toLowerCase());
      expect(discovered.payoutToken.toString().toLowerCase()).toBe(l1.token.toLowerCase());
      await relayer.waitForOperation(discovered.operationId, row => row.status === 'executed');

      const [receipt] = await findSweepReceipt(sipa);
      expect(receipt).toBeDefined();
      // The relayer sent the executor, and the executor called the deposit subsidy.
      expect(receipt.to?.toLowerCase()).toBe(l1.operationExecutor.toLowerCase());
      expect(receipt.from.toLowerCase()).toBe(relayerAddress.toLowerCase());
      await expectContractCode(l1Client, sipa);
      expect(await token.read.balanceOf([sipa])).toBe(0n);
      expect(await token.read.balanceOf([l1.operationExecutor])).toBe(0n);

      // The fee a sweep charges is its implementation's own immutable, and the same number the subsidy quotes
      // against — read it off the implementation the broadcast named.
      const depositFee = await getContract({
        address: l1.depositSIPAImplementation,
        abi: SIPAAbi,
        client: l1Client,
      }).read.DEPOSIT_FEE();
      /** What the transaction's gas is worth in the (USD-pegged) token, at the price the sweep was mined at. */
      const gasCostOf = (gasUsed: bigint, gasPrice: bigint): bigint =>
        (gasUsed * gasPrice * FLOOR_CLEARING_ETH_USD * 10n ** TOKEN_DECIMALS) /
        (10n ** 18n * 10n ** BigInt(FEED_DECIMALS));
      /**
       * The invariant the whole model rests on: what the relayer takes home beyond its guaranteed profit can never
       * exceed what the transaction cost it. The relayer's outlay is `gasUsed * effectiveGasPrice` — the quote
       * prices gas a notch under that same price, and the executor's own overhead is on top of what the deposit subsidy
       * metered. `receipt.gasUsed` is net of refunds the quote hands back on top, so this stays the strict form.
       */
      const expectNotOverPaid = (subsidy: bigint, gasUsed: bigint, gasPrice: bigint) => {
        expect(subsidy + depositFee - SUBSIDY_MIN_PROFIT).toBeLessThanOrEqual(gasCostOf(gasUsed, gasPrice));
      };

      // The payout — the fee plus the subsidy — reached the relayer through the executor.
      const s1 = (await token.read.balanceOf([relayerAddress])) - depositFee;
      expect(s1).toBeGreaterThan(0n);
      expect(s1).toBeLessThanOrEqual(SUBSIDY_MAX);
      expectNotOverPaid(s1, receipt.gasUsed, receipt.effectiveGasPrice);
      expect(await token.read.balanceOf([l1.portal])).toBe(DEPOSIT_AMOUNT - depositFee);
      expect(await token.read.balanceOf([l1.depositSubsidy])).toBe(SUBSIDY_BUDGET - s1);

      await retryUntil(
        async () => {
          relayer.assertHealthy();
          return (await relayer.store.listPendingL1Operations()).length === 0 ? true : undefined;
        },
        'pending L1 operation cleanup',
        120,
        1,
      );
    },
    TIMEOUT,
  );
});
