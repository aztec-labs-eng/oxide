/**
 * The quote against mainnet state: anvil runs on chain 1 with the accounts of the fork fixture that the forge fork
 * suites load (`l1-contracts/test/fixtures/fork/`), so the PSM, the 3pool and the DAI/WETH pair price it. For each
 * route, a real `execute` from the portal on the same state must pay exactly the quote, with the quote as `minOut`.
 */
import { startAnvil } from '@aztec-labs/ethereum/test';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  MockV3AggregatorAbi,
  MockV3AggregatorBytecode,
  StablecoinWithdrawalExecutorAbi,
  StablecoinWithdrawalExecutorBytecode,
} from '@oxide/l1-contracts/artifacts.js';
import { MAINNET_DAI, MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts/deposit_tokens.js';
import { encodeExecutorRelayerPayload } from '@oxide/oxide-lib/executor.js';
import { encodeStablecoinWithdrawalPayload } from '@oxide/oxide-lib/stablecoin_withdrawal_executor.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  type Address,
  type Hex,
  bytesToHex,
  createTestClient,
  encodeAbiParameters,
  erc20Abi,
  http,
  keccak256,
  numberToHex,
  parseAbi,
  publicActions,
  walletActions,
} from 'viem';
import { mainnet } from 'viem/chains';

import { type StablecoinWithdrawalExecutor, stablecoinWithdrawalRoute } from './stablecoin_withdrawal_executor.js';
import { findBalanceOfSlot, quoteStablecoinWithdrawal } from './stablecoin_withdrawal_quote.js';

const FIXTURE = fileURLToPath(
  new URL('../../../../l1-contracts/test/fixtures/fork/mainnet_25700000_allocs.json', import.meta.url),
);
const CHAINLINK_ETH_USD = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419' as Address;
const PORTAL = '0x00000000000000000000000000000000000a11ce' as Address;
const DEPLOYER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
const BENEFICIARY = EthAddress.fromString('0x000000000000000000000000000000000000bee5');
const TIP_RECIPIENT = EthAddress.fromString('0x0000000000000000000000000000000000071900');
const FEE = 10n ** 18n;
const RELAYER_TIP = 5n * 10n ** 18n;
const AMOUNT = 2_500n * 10n ** 18n;
const GAS_SHARE = 15n * 10n ** 18n;
const RECOVERY_COMMITMENT = `0x00${'ab'.repeat(31)}` as Hex;

const TIMEOUT = 120_000;

type Allocs = Record<string, { balance?: Hex; nonce?: Hex; code?: Hex; storage?: Record<Hex, Hex> }>;

let stop: () => Promise<void>;
let client: ReturnType<typeof testClient>;
let paying: StablecoinWithdrawalExecutor;
let skipping: StablecoinWithdrawalExecutor;

const testClient = (rpcUrl: string) =>
  createTestClient({ chain: mainnet, mode: 'anvil', transport: http(rpcUrl, { batch: true }), pollingInterval: 50 })
    .extend(publicActions)
    .extend(walletActions);

/** Puts the fork fixture's accounts on the anvil chain. */
async function loadAllocs() {
  const allocs = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Allocs;
  for (const [address, account] of Object.entries(allocs)) {
    const at = address as Address;
    await Promise.all([
      account.code && account.code !== '0x' ? client.setCode({ address: at, bytecode: account.code }) : undefined,
      account.balance ? client.setBalance({ address: at, value: BigInt(account.balance) }) : undefined,
      account.nonce ? client.setNonce({ address: at, nonce: Number(BigInt(account.nonce)) }) : undefined,
      ...Object.entries(account.storage ?? {}).map(([index, value]) =>
        client.setStorageAt({ address: at, index: index as Hex, value: value as Hex }),
      ),
    ]);
  }
}

/** A feed that answers `answer` now, so the price is recent at any anvil time. */
async function deployFeed(answer: bigint): Promise<EthAddress> {
  const hash = await client.deployContract({
    abi: MockV3AggregatorAbi,
    bytecode: MockV3AggregatorBytecode,
    args: [8, answer],
    account: DEPLOYER,
  });
  return EthAddress.fromString((await client.waitForTransactionReceipt({ hash })).contractAddress!);
}

async function deployExecutor(feed: EthAddress): Promise<StablecoinWithdrawalExecutor> {
  const hash = await client.deployContract({
    abi: StablecoinWithdrawalExecutorAbi,
    bytecode: StablecoinWithdrawalExecutorBytecode,
    args: [PORTAL, FEE, BENEFICIARY.toString(), feed.toString()],
    account: DEPLOYER,
  });
  const address = EthAddress.fromString((await client.waitForTransactionReceipt({ hash })).contractAddress!);
  return { address, fee: FEE, asset: MAINNET_DAI, subsidy: EthAddress.ZERO };
}

interface Payout {
  outputToken?: EthAddress;
  daiForGas?: bigint;
}

/** What a real `execute` from the portal pays a fresh recipient, with `minOut` set; the chain is restored after. */
async function executeForReal(
  executor: StablecoinWithdrawalExecutor,
  recipient: EthAddress,
  payout: Payout & { minOut: bigint },
) {
  const snapshot = await client.snapshot();
  try {
    const executed = AMOUNT;
    const slot = await findBalanceOfSlot(client, MAINNET_DAI.toString());
    await client.setStorageAt({
      address: MAINNET_DAI.toString(),
      index: keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [executor.address.toString(), slot]),
      ),
      value: numberToHex(executed, { size: 32 }),
    });
    const output = (payout.outputToken ?? MAINNET_DAI).toString();
    const balanceOf = () =>
      client.readContract({ address: output, abi: erc20Abi, functionName: 'balanceOf', args: [recipient.toString()] });
    const [outBefore, ethBefore] = await Promise.all([
      balanceOf(),
      client.getBalance({ address: recipient.toString() }),
    ]);
    const userPayload = encodeStablecoinWithdrawalPayload({
      route: stablecoinWithdrawalRoute(executor, payout.outputToken, payout.daiForGas ?? 0n),
      recipient,
      daiForGas: payout.daiForGas ?? 0n,
      minOut: payout.minOut,
      recoveryCommitment: RECOVERY_COMMITMENT,
      relayerTip: RELAYER_TIP,
    });
    const hash = await client.writeContract({
      address: executor.address.toString(),
      abi: StablecoinWithdrawalExecutorAbi,
      functionName: 'execute',
      args: [
        0,
        executed,
        bytesToHex(userPayload),
        bytesToHex(encodeExecutorRelayerPayload({ tipRecipient: TIP_RECIPIENT })),
      ],
      account: PORTAL,
    });
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe('success');
    const [outAfter, ethAfter] = await Promise.all([balanceOf(), client.getBalance({ address: recipient.toString() })]);
    return { amountOut: outAfter - outBefore, gasOut: ethAfter - ethBefore };
  } finally {
    await client.revert({ id: snapshot });
  }
}

const quote = (executor: StablecoinWithdrawalExecutor, recipient: EthAddress, payout: Payout) =>
  quoteStablecoinWithdrawal(client, {
    executor,
    recipient,
    amount: AMOUNT,
    proverTip: 0n,
    relayerTip: RELAYER_TIP,
    ...payout,
  });

beforeAll(async () => {
  const anvil = await startAnvil({ port: 0, chainId: 1 });
  stop = anvil.stop;
  client = testClient(anvil.rpcUrl);
  await loadAllocs();
  // A portal that names mainnet DAI as its asset, as the executor's constructor reads it.
  await client.setCode({ address: PORTAL, bytecode: `0x73${MAINNET_DAI.toString().slice(2)}60005260206000f3` });
  await client.impersonateAccount({ address: PORTAL });
  await client.setBalance({ address: PORTAL, value: 10n ** 20n });
  const [, answer] = await client.readContract({
    address: CHAINLINK_ETH_USD,
    abi: parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']),
    functionName: 'latestRoundData',
  });
  paying = await deployExecutor(await deployFeed(answer));
  // An ETH price so low that the pair pays far less ETH than the feed asks for, so the executor skips the gas share.
  skipping = await deployExecutor(await deployFeed(answer / 10n));
}, 300_000);

afterAll(async () => {
  await stop?.();
});

describe('quoteStablecoinWithdrawal on mainnet state', () => {
  const recipient = EthAddress.fromString('0x000000000000000000000000000000000000d00d');

  it.each([
    ['DAI', {}],
    ['USDC', { outputToken: MAINNET_USDC }],
    ['USDT', { outputToken: MAINNET_USDT }],
    ['DAI with a gas share', { daiForGas: GAS_SHARE }],
    ['USDC with a gas share', { outputToken: MAINNET_USDC, daiForGas: GAS_SHARE }],
    ['USDT with a gas share', { outputToken: MAINNET_USDT, daiForGas: GAS_SHARE }],
  ] as [string, Payout][])(
    'quotes %s as exactly what execute pays',
    async (_, payout) => {
      const quoted = await quote(paying, recipient, payout);
      expect(quoted.amountOut).toBeGreaterThan(0n);
      expect(payout.daiForGas ? quoted.gasOut > 0n : quoted.gasOut === 0n).toBe(true);
      const minOut = payout.outputToken ? quoted.amountOut : 0n;
      expect(await executeForReal(paying, recipient, { ...payout, minOut })).toEqual(quoted);
    },
    TIMEOUT,
  );

  it(
    'quotes a gas share that the pair skips as paid, so its minOut holds whether the share pays or not',
    async () => {
      const payout = { outputToken: MAINNET_USDC, daiForGas: GAS_SHARE };
      const quoted = await quote(skipping, recipient, payout);
      expect(quoted.gasOut).toBe(0n);
      expect(quoted.amountOut).toBe((await quote(paying, recipient, payout)).amountOut);
      const skipped = await executeForReal(skipping, recipient, { ...payout, minOut: quoted.amountOut });
      expect(skipped.gasOut).toBe(0n);
      expect(skipped.amountOut).toBeGreaterThan(quoted.amountOut);
      const paid = await executeForReal(paying, recipient, { ...payout, minOut: quoted.amountOut });
      expect(paid.amountOut).toBe(quoted.amountOut);
    },
    TIMEOUT,
  );
});
