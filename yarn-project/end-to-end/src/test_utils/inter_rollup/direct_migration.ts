// The direct migration path of the destination: one `MigrationExecutor` for each source portal, with its migration
// subsidy. A refund of the frozen source portal that names the executor deposits into the destination portal in the same
// L1 transaction, and the subsidy pays the relayer that runs it.
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MockV3AggregatorAbi, TestERC20Abi, deployMigrationExecutor } from '@oxide/l1-contracts';
import { MigrationExecutorAbi, MigrationSubsidyAbi } from '@oxide/l1-contracts/artifacts.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import {
  type Address,
  type Hash,
  type PublicClient,
  getAddress,
  getContract,
  keccak256,
  parseAbi,
  parseEventLogs,
} from 'viem';

import { waitForL1 } from '../l1/l1.js';
import type { RollupSetup } from '../rollup/rollup_setup.js';
import { becomeMinterOf } from './cutover.js';

const E18 = 10n ** 18n;
const WEI_PER_ETH = 10n ** 18n;

/** The config that the subsidy owner sets: 0.1 tokens of profit, at most 50 tokens for each operation, 1 token floor. */
export const MIGRATION_SUBSIDY_CONFIG = {
  /** The profit covers the gap between the gas that the subsidy meters and the floor that the relayer requires. */
  targetRelayerProfit: E18 / 10n,
  maxSubsidyPerOperation: 50n * E18,
  minMigratedAmount: E18,
} as const;

/** What the subsidy owner funds each subsidy with. It covers every direct scenario. */
export const MIGRATION_SUBSIDY_FUNDING = 1_000n * E18;

/** The migration executor of one source portal, and the subsidy that its constructor created. */
export interface DirectMigration {
  executor: Address;
  subsidy: Address;
  /** The token that the subsidy pays the relayer in (`TOKEN`). The relayer operation must name it as its payout token. */
  payoutToken: Address;
}

/** One subsidy payment to the relayer's `OperationExecutor`, and the gas that it priced. */
export interface SubsidyPayment {
  txHash: Hash;
  amount: bigint;
  /** The gas that the relayer's transaction used, from its L1 receipt. */
  gasUsed: bigint;
  /** The gas that the subsidy priced for the transaction. The test gets it back from `amount`. */
  pricedGas: bigint;
  /** True when the transaction opened a new Inbox bucket. The first message of a bucket costs more gas. */
  openedInboxBucket: boolean;
  /** True when the relayer's account held the payout token before the transaction. */
  relayerHeldToken: boolean;
}

/** The Inbox event that each L1-to-L2 message emits. It tells the bucket that the message went into. */
const INBOX_ABI = parseAbi([
  'struct L1Actor { address actor; uint256 chainId; }',
  'struct L2Actor { bytes32 actor; uint256 version; }',
  'struct L1ToL2Msg { L1Actor sender; L2Actor recipient; bytes32 content; bytes32 secretHash; uint256 index; }',
  'event MessageSent(bytes32 indexed hash, bytes32 inboxRollingHash, uint256 bucketSeq, L1ToL2Msg message)',
  'function getCurrentBucketSeq() view returns (uint64)',
]);

/**
 * Deploys a `MigrationExecutor` from `sourcePortal` to `destinationPortal`, as the destination does before the freeze.
 * The test account owns the subsidy: it sets the config and funds the subsidy with `payoutToken`. The subsidy accepts
 * only an `OperationExecutor` with the code of `operationExecutor`.
 */
export async function deployDirectMigration(
  dest: RollupSetup,
  publicClient: PublicClient,
  args: { sourcePortal: Address; destinationPortal: Address; payoutToken: Address; operationExecutor: Address },
): Promise<DirectMigration> {
  const l1Client = dest.context.deployL1ContractsValues.l1Client as ExtendedViemWalletClient;
  const code = await publicClient.getCode({ address: args.operationExecutor });
  if (!code) {
    throw new Error(`The OperationExecutor ${args.operationExecutor} has no code`);
  }
  const { executor, subsidy } = await deployMigrationExecutor(l1Client, {
    sourcePortal: EthAddress.fromString(args.sourcePortal),
    destinationPortal: EthAddress.fromString(args.destinationPortal),
    payoutToken: EthAddress.fromString(args.payoutToken),
    subsidyOwner: EthAddress.fromString(l1Client.account.address),
    operationExecutorCodeHash: keccak256(code),
    priceFeed: dest.priceFeed,
  });
  const subsidyAddress = getAddress(subsidy.toString());
  const { targetRelayerProfit, maxSubsidyPerOperation, minMigratedAmount } = MIGRATION_SUBSIDY_CONFIG;
  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: subsidyAddress,
      abi: MigrationSubsidyAbi,
      functionName: 'setConfig',
      args: [targetRelayerProfit, maxSubsidyPerOperation, minMigratedAmount],
    }),
  );
  await mintAsTokenOwner(dest, args.payoutToken, subsidyAddress, MIGRATION_SUBSIDY_FUNDING);
  return {
    executor: getAddress(executor.toString()),
    subsidy: subsidyAddress,
    payoutToken: getAddress(args.payoutToken),
  };
}

/**
 * Mints `amount` of a test token to `to`. The source deployed the token, so the test adds its own L1 account as a
 * minter first, as the token owner.
 */
async function mintAsTokenOwner(dest: RollupSetup, token: Address, to: Address, amount: bigint): Promise<void> {
  const l1Client = dest.context.deployL1ContractsValues.l1Client as ExtendedViemWalletClient;
  const contract = getContract({ address: token, abi: TestERC20Abi, client: l1Client });
  if (!(await contract.read.minters([l1Client.account.address]))) {
    await becomeMinterOf(dest, token);
  }
  await waitForL1(l1Client, await contract.write.mint([to, amount]));
}

/** The payout-token balance of the subsidy. */
export function subsidyBalance(publicClient: PublicClient, migration: DirectMigration): Promise<bigint> {
  return publicClient.readContract({
    address: migration.payoutToken,
    abi: TestERC20Abi,
    functionName: 'balanceOf',
    args: [migration.subsidy],
  });
}

/**
 * Every payment of the subsidy to `operationExecutor` in a block after `fromBlock`, with the gas that the subsidy
 * priced. The subsidy paid `pricedGas * gasPrice * tokenPerEth / 1e18` plus `targetRelayerProfit`, where `tokenPerEth`
 * is the ETH/USD feed in payout-token units (`TOKEN_DECIMALS`), and `gasPrice` is the transaction's gas price capped at
 * the base fee plus `MAX_PRIORITY_FEE_WEI`. This function gets `pricedGas` back from the payment. It fails if the
 * payment is capped or if no `pricedGas` gives exactly the payment.
 */
export async function subsidyPayments(
  publicClient: PublicClient,
  migration: DirectMigration,
  { operationExecutor, priceFeed, fromBlock }: { operationExecutor: Address; priceFeed: Address; fromBlock: bigint },
): Promise<SubsidyPayment[]> {
  const transfers = await getContract({
    address: migration.payoutToken,
    abi: TestERC20Abi,
    client: publicClient,
  }).getEvents.Transfer({ from: migration.subsidy, to: operationExecutor }, { fromBlock: fromBlock + 1n });
  const [feedDecimals, tokenDecimals] = await Promise.all([
    publicClient.readContract({ address: priceFeed, abi: MockV3AggregatorAbi, functionName: 'decimals' }),
    publicClient.readContract({ address: migration.subsidy, abi: MigrationSubsidyAbi, functionName: 'TOKEN_DECIMALS' }),
  ]);
  const { targetRelayerProfit, maxSubsidyPerOperation } = MIGRATION_SUBSIDY_CONFIG;
  return await Promise.all(
    transfers.map(async transfer => {
      const receipt = await publicClient.getTransactionReceipt({ hash: transfer.transactionHash });
      // The feed price that the subsidy read in the transaction's block.
      const [, usdPerEth] = await publicClient.readContract({
        address: priceFeed,
        abi: MockV3AggregatorAbi,
        functionName: 'latestRoundData',
        blockNumber: receipt.blockNumber,
      });
      const tokenPerEth = (BigInt(usdPerEth) * 10n ** BigInt(tokenDecimals)) / 10n ** BigInt(feedDecimals);
      const amount = transfer.args.value!;
      if (amount <= targetRelayerProfit || amount >= maxSubsidyPerOperation) {
        throw new Error(`The subsidy payment ${amount} in ${transfer.transactionHash} is not a priced gas cost`);
      }
      const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
      const cappedGasPrice = min(receipt.effectiveGasPrice, block.baseFeePerGas! + MAX_PRIORITY_FEE_WEI);
      const tokenPerGas = cappedGasPrice * tokenPerEth;
      const gasCost = amount - targetRelayerProfit;
      const pricedGas = (gasCost * WEI_PER_ETH + tokenPerGas - 1n) / tokenPerGas;
      if ((pricedGas * tokenPerGas) / WEI_PER_ETH !== gasCost) {
        throw new Error(`No priced gas gives the subsidy payment ${amount} in ${transfer.transactionHash}`);
      }
      const [openedInboxBucket, relayerBalance] = await Promise.all([
        opensInboxBucket(publicClient, receipt),
        publicClient.readContract({
          address: migration.payoutToken,
          abi: TestERC20Abi,
          functionName: 'balanceOf',
          args: [receipt.from],
          blockNumber: receipt.blockNumber - 1n,
        }),
      ]);
      return {
        txHash: transfer.transactionHash,
        amount,
        gasUsed: receipt.gasUsed,
        pricedGas,
        openedInboxBucket,
        relayerHeldToken: relayerBalance > 0n,
      };
    }),
  );
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** True when a message of the transaction went into an Inbox bucket that did not exist before its block. */
async function opensInboxBucket(
  publicClient: PublicClient,
  receipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>,
): Promise<boolean> {
  const messages = parseEventLogs({ abi: INBOX_ABI, eventName: 'MessageSent', logs: receipt.logs });
  if (messages.length !== 1) {
    throw new Error(`Expected one Inbox message in ${receipt.transactionHash}, got ${messages.length}`);
  }
  const [message] = messages;
  const seqBefore = await publicClient.readContract({
    address: message.address,
    abi: INBOX_ABI,
    functionName: 'getCurrentBucketSeq',
    blockNumber: receipt.blockNumber - 1n,
  });
  return message.args.bucketSeq > BigInt(seqBefore);
}

/** The `Migrated` events of `migration`'s executor for `recipientCommitment`. */
export async function migratedEvents(
  publicClient: PublicClient,
  migration: DirectMigration,
  recipientCommitment: `0x${string}`,
): Promise<{ migrated: bigint; relayerTip: bigint; tipRecipient: Address }[]> {
  const events = await getContract({
    address: migration.executor,
    abi: MigrationExecutorAbi,
    client: publicClient,
  }).getEvents.Migrated({ recipientCommitment }, { fromBlock: 0n });
  return events.map(({ args }) => ({
    migrated: args.migrated!,
    relayerTip: args.relayerTip!,
    tipRecipient: getAddress(args.tipRecipient!),
  }));
}
