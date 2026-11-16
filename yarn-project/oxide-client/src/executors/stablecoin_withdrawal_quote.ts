// Bindings-free: external clients (the zk.money wallet) import this module without the Noir contract bindings.
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { StablecoinWithdrawalExecutorAbi } from '@oxide/l1-contracts/artifacts.js';
import { encodeExecutorRelayerPayload } from '@oxide/oxide-lib/executor.js';
import {
  StablecoinWithdrawalRoute,
  encodeStablecoinWithdrawalPayload,
} from '@oxide/oxide-lib/stablecoin_withdrawal_executor.js';

import {
  type Address,
  BaseError,
  type Hex,
  type PublicClient,
  bytesToHex,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  keccak256,
  numberToHex,
  parseAbi,
  parseEventLogs,
} from 'viem';

import { type StablecoinWithdrawalExecutor, stablecoinWithdrawalRoute } from './stablecoin_withdrawal_executor.js';

/** Mirror of `StablecoinWithdrawalExecutor.sol`'s `WETH`. The executor unwraps the ETH of a gas share from it. */
export const MAINNET_WETH = EthAddress.fromString('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2');

const WETH_WITHDRAWAL_ABI = parseAbi(['event Withdrawal(address indexed src, uint256 wad)']);

/** `IExecutor.Flow.Withdrawal`. */
const WITHDRAWAL_FLOW = 0;

/** The simulation opens no recovery. The commitment only has to be nonzero and fit in 248 bits. */
const SIMULATION_COMMITMENT =
  `0x00${keccak256(new TextEncoder().encode('oxide.stablecoin-withdrawal-quote')).slice(4)}` as Hex;

const SIMULATION_TIP_RECIPIENT = EthAddress.fromString(
  `0x${keccak256(new TextEncoder().encode('oxide.stablecoin-withdrawal-quote.tip-recipient')).slice(-40)}`,
);

/** Storage slots that the balance probe tries for the asset's `balanceOf` mapping. DAI keeps it at 2. */
const BALANCE_SLOT_CANDIDATES = 32;
const BALANCE_SLOT_MARKER = 1n << 128n;
const BALANCE_PROBE_HOLDER = '0x1111111111111111111111111111111111111111';

export interface StablecoinWithdrawalQuoteArgs {
  /** The deployment's `StablecoinWithdrawalExecutor` and the asset that it pays. */
  executor: Pick<StablecoinWithdrawalExecutor, 'address' | 'asset'>;
  recipient: EthAddress;
  amount: bigint;
  proverTip: bigint;
  relayerTip: bigint;
  /** As {@link StablecoinWithdrawalArgs.outputToken}. Omit it for the portal's asset as is. */
  outputToken?: EthAddress;
  /** As {@link StablecoinWithdrawalArgs.daiForGas}. */
  daiForGas?: bigint;
}

export interface StablecoinWithdrawalQuote {
  /** What `recipient` gets in `outputToken`, in its decimals. Use it to set `minOut`. */
  amountOut: bigint;
  /** The ETH that the gas share pays, in wei. 0 when the swap price is more than 2% under the ETH/USD feed now. */
  gasOut: bigint;
}

/**
 * What `recipient` gets if the withdrawal is finalized now. The quote simulates the executor's `execute` as its portal
 * calls it, with the executor funded by a state override, so the PSM, the 3pool and the DAI/WETH pair price it.
 *
 * A gas share that the executor skips now is quoted as paid: `amountOut` is the output of the amount without the gas
 * share. Thus a `minOut` from the quote stays valid when the gas share pays at finalization. If the gas share is
 * skipped at finalization, `recipient` gets more.
 *
 * Throws when the simulated `execute` reverts, for example when the PSM is halted, a pool cannot fill, or the price
 * feed is not recent.
 */
export async function quoteStablecoinWithdrawal(
  client: Pick<PublicClient, 'readContract' | 'simulateBlocks'>,
  args: StablecoinWithdrawalQuoteArgs,
): Promise<StablecoinWithdrawalQuote> {
  stablecoinWithdrawalRoute(args.executor, args.outputToken, args.daiForGas ?? 0n);
  const [portal, balanceSlot] = await Promise.all([
    client.readContract({
      address: args.executor.address.toString(),
      abi: StablecoinWithdrawalExecutorAbi,
      functionName: 'PORTAL',
    }),
    findBalanceOfSlot(client, args.executor.asset.toString()),
  ]);
  const simulate = (executed: bigint, daiForGas: bigint) =>
    simulateExecute(client, args, { portal, balanceSlot, executed, daiForGas });
  const daiForGas = args.daiForGas ?? 0n;
  const executed = args.amount - args.proverTip;
  const quote = await simulate(executed, daiForGas);
  if (daiForGas === 0n || quote.gasOut > 0n) {
    return quote;
  }
  const { amountOut } = await simulate(executed - daiForGas, 0n);
  return { amountOut, gasOut: 0n };
}

async function simulateExecute(
  client: Pick<PublicClient, 'simulateBlocks'>,
  args: StablecoinWithdrawalQuoteArgs,
  run: { portal: Address; balanceSlot: bigint; executed: bigint; daiForGas: bigint },
): Promise<StablecoinWithdrawalQuote> {
  const executor = args.executor.address.toString();
  const outputToken = (args.outputToken ?? args.executor.asset).toString();
  const route = stablecoinWithdrawalRoute(args.executor, args.outputToken, run.daiForGas);
  const userPayload = encodeStablecoinWithdrawalPayload({
    route,
    recipient: args.recipient,
    daiForGas: run.daiForGas,
    minOut: route === StablecoinWithdrawalRoute.DAI ? 0n : 1n,
    recoveryCommitment: SIMULATION_COMMITMENT,
    relayerTip: args.relayerTip,
  });
  const relayerPayload = encodeExecutorRelayerPayload({ tipRecipient: SIMULATION_TIP_RECIPIENT });
  const [block] = await client.simulateBlocks({
    blocks: [
      {
        stateOverrides: [
          {
            address: args.executor.asset.toString(),
            stateDiff: [
              { slot: mappingSlot(executor, run.balanceSlot), value: numberToHex(run.executed, { size: 32 }) },
            ],
          },
        ],
        calls: [
          {
            account: run.portal,
            to: executor,
            data: encodeFunctionData({
              abi: StablecoinWithdrawalExecutorAbi,
              functionName: 'execute',
              args: [WITHDRAWAL_FLOW, run.executed, bytesToHex(userPayload), bytesToHex(relayerPayload)],
            }),
          },
        ],
      },
    ],
  });
  const call = block?.calls[0];
  if (!call) {
    throw new Error('The stablecoin withdrawal simulation returned no call');
  }
  if (call.status === 'failure') {
    const reason = call.error instanceof BaseError ? call.error.shortMessage : call.error.message;
    throw new Error(`The stablecoin withdrawal reverts: ${reason}`, { cause: call.error });
  }
  const amountOut = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: call.logs ?? [],
    args: { to: args.recipient.toString() },
  })
    .filter(log => isAddressEqual(log.address, outputToken))
    .reduce((sum, log) => sum + log.args.value, 0n);
  const gasOut = parseEventLogs({
    abi: WETH_WITHDRAWAL_ABI,
    eventName: 'Withdrawal',
    logs: call.logs ?? [],
    args: { src: executor },
  })
    .filter(log => isAddressEqual(log.address, MAINNET_WETH.toString()))
    .reduce((sum, log) => sum + log.args.wad, 0n);
  return { amountOut, gasOut };
}

/** The storage slot of the `balanceOf` mapping of `token`, found with a probe that marks each candidate slot. */
export async function findBalanceOfSlot(client: Pick<PublicClient, 'readContract'>, token: Address): Promise<bigint> {
  const stateDiff = Array.from({ length: BALANCE_SLOT_CANDIDATES }, (_, slot) => ({
    slot: mappingSlot(BALANCE_PROBE_HOLDER, BigInt(slot)),
    value: numberToHex(BALANCE_SLOT_MARKER + BigInt(slot), { size: 32 }),
  }));
  const read = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [BALANCE_PROBE_HOLDER],
    stateOverride: [{ address: token, stateDiff }],
  });
  const slot = read - BALANCE_SLOT_MARKER;
  if (slot < 0n || slot >= BigInt(BALANCE_SLOT_CANDIDATES)) {
    throw new Error(
      `${token} keeps balanceOf in no Solidity mapping in storage slots 0 to ${BALANCE_SLOT_CANDIDATES - 1}`,
    );
  }
  return slot;
}

/** The storage slot of `key` in a Solidity `mapping(address => …)` at `slot`. */
function mappingSlot(key: Address, slot: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [key, slot]));
}
