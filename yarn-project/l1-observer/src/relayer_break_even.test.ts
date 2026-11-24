import { OperationExecutorAbi } from '@oxide/l1-contracts/abis/OperationExecutor.js';
import { LegacyOperationExecutorAbi } from '@oxide/l1-contracts/legacy_operation_executor.js';

import { describe, expect, it } from '@jest/globals';
import {
  type Address,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
  type PublicClient,
  getAbiItem,
  toFunctionSelector,
} from 'viem';

import { parseManifest } from './deployment_manifest.js';
import { type RelayerPrice, readRelayerPrices } from './relayer_break_even.js';
import {
  DEPOSIT_SUBSIDY,
  MANIFEST_URL,
  TOKEN,
  WITHDRAWAL_SUBSIDY,
  ZERO_ADDRESS,
  deploymentOf,
  entry,
  manifestOf,
  releasesDocument,
} from './test_helpers.js';

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const FEED = '0x0000000000000000000000000000000000000201' as Address;
const FORWARDING_TABLE = '0x0000000000000000000000000000000000000202';
const OPERATION_EXECUTOR = '0x0000000000000000000000000000000000000203';
const NOW = 10_000n;
const SUSDS = '0x0000000000000000000000000000000000000204' as Address;
const SUSDS_PORTAL = '0x0000000000000000000000000000000000000205' as Address;
const SUSDS_WITHDRAWAL_SUBSIDY = '0x0000000000000000000000000000000000000206' as Address;
const SUSDS_DEPOSIT_SUBSIDY = '0x0000000000000000000000000000000000000207' as Address;
const DEPOSIT_FACTORY = '0x0000000000000000000000000000000000000208' as Address;
const REGISTRATION_FACTORY = '0x0000000000000000000000000000000000000209' as Address;
const ADD_PASSKEY_FACTORY = '0x000000000000000000000000000000000000020a' as Address;
const WITH_SWEEPS = {
  forwardingTable: FORWARDING_TABLE,
  operationExecutor: OPERATION_EXECUTOR,
  depositSIPAFactory: DEPOSIT_FACTORY,
  registrationSIPAFactory: REGISTRATION_FACTORY,
  addPasskeySIPAFactory: ADD_PASSKEY_FACTORY,
};

const minTip = (kind: string, value: bigint, tokenSymbol = 'USDC') => ({
  measure: 'minTip',
  kind,
  tokenSymbol,
  tokenDecimals: 18,
  value,
});
const breakEven = (kind: string, value: bigint, tokenSymbol = 'USDC') => ({
  measure: 'breakEven',
  kind,
  tokenSymbol,
  value,
});
const kindsOf = (prices: RelayerPrice[] | undefined) => prices?.map(price => price.kind);

describe('readRelayerPrices', () => {
  it('prices each withdrawal flow and each sweep intent that the forwarding table lists', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([
      minTip('withdrawal', 1_765_000_000_000_000_000n),
      minTip('frozen_notes_refund', 28_571_800_000_000_000_000n),
      minTip('frozen_deposits_refund', 28_270_600_000_000_000_000n),
      minTip('unprocessed_deposit_refund', 27_517_600_000_000_000_000n),
      breakEven('deposit', 1_089_943_502n),
      breakEven('add_passkey', 364_530_744n),
    ]);
  });

  it('prices the gas at the fee ceiling for a legacy OperationExecutor', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readRelayerPrices({
      client: fakeClient(NOW - 60n, LegacyOperationExecutorAbi),
      manifest,
    });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([
      minTip('withdrawal', 5_515_000_000_000_000_000n),
      minTip('frozen_notes_refund', 59_021_800_000_000_000_000n),
      minTip('frozen_deposits_refund', 58_420_600_000_000_000_000n),
      minTip('unprocessed_deposit_refund', 56_917_600_000_000_000_000n),
      breakEven('deposit', 74_161_958n),
      breakEven('add_passkey', 0n),
    ]);
  });

  it('prices every bridge of a label with its own token and subsidies', async () => {
    const usdc = entry({ ...WITH_SWEEPS, feeToken: TOKEN });
    const susds = entry({
      ...WITH_SWEEPS,
      feeToken: TOKEN,
      portal: SUSDS_PORTAL,
      token: SUSDS,
      withdrawalSubsidy: SUSDS_WITHDRAWAL_SUBSIDY,
      depositSubsidy: SUSDS_DEPOSIT_SUBSIDY,
    });
    const manifest = parseManifest(MANIFEST_URL, releasesDocument([deploymentOf(usdc, susds)]));

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    const prices = value.get('v1')!;
    expect(prices.filter(price => price.tokenSymbol === 'sUSDS')).toEqual([
      minTip('withdrawal', 3_765_000_000_000_000_000n, 'sUSDS'),
      minTip('frozen_notes_refund', 30_571_800_000_000_000_000n, 'sUSDS'),
      minTip('frozen_deposits_refund', 30_270_600_000_000_000_000n, 'sUSDS'),
      minTip('unprocessed_deposit_refund', 29_517_600_000_000_000_000n, 'sUSDS'),
      breakEven('deposit', 148_323_917n, 'sUSDS'),
      breakEven('add_passkey', 0n, 'sUSDS'),
    ]);
    expect(prices.filter(price => price.tokenSymbol === 'USDC')).toHaveLength(6);
  });

  it('publishes only the withdrawal flows when the entry has no forwarding table', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(kindsOf(value.get('v1'))).toEqual([
      'withdrawal',
      'frozen_notes_refund',
      'frozen_deposits_refund',
      'unprocessed_deposit_refund',
    ]);
  });

  it('publishes only the sweep intents when the entry has no withdrawal subsidy', async () => {
    const manifest = manifestOf([entry({ ...WITH_SWEEPS, withdrawalSubsidy: ZERO_ADDRESS })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([breakEven('deposit', 1_089_943_502n), breakEven('add_passkey', 364_530_744n)]);
  });

  it('fails the label when the price feed answer is stale', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 3_601n), manifest });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.error.message)).toEqual([
      `the price feed ${FEED} answer is not positive or is stale`,
    ]);
  });

  it('skips a label that has no operationExecutor', async () => {
    const manifest = manifestOf([entry({ forwardingTable: FORWARDING_TABLE })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.size).toBe(0);
  });

  it('skips only the kinds whose reads revert or return no data', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      modeledTxGas: ([flow]) => {
        if (flow === 1) {
          throw new ContractFunctionRevertedError({ abi: [], functionName: 'modeledTxGas' });
        }
        return MODELED_GAS[flow as number];
      },
      $sweepGasCeilings: ([key]) => {
        if (kindOf(key) === 'deposit') {
          throw new ContractFunctionZeroDataError({ functionName: '$sweepGasCeilings' });
        }
        return sweepGasCeiling(key);
      },
    });

    const { value, failures } = await readRelayerPrices({ client, manifest });

    expect(failures).toEqual([]);
    expect(kindsOf(value.get('v1'))).toEqual([
      'withdrawal',
      'frozen_deposits_refund',
      'unprocessed_deposit_refund',
      'add_passkey',
    ]);
  });

  it('skips a sweep intent that the deposit subsidy does not subsidize', async () => {
    const manifest = manifestOf([entry({ ...WITH_SWEEPS, withdrawalSubsidy: ZERO_ADDRESS })]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      $sweepGasCeilings: ([key]) => (kindOf(key) === 'add_passkey' ? [true, 0n] : sweepGasCeiling(key)),
    });

    const { value, failures } = await readRelayerPrices({ client, manifest });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([breakEven('deposit', 1_089_943_502n)]);
  });

  it('fails the label when a kind read has a transient RPC error', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      $sweepGasCeilings: () => {
        throw new HttpRequestError({ url: 'https://rpc.example', details: 'timeout' });
      },
    });

    const { value, failures } = await readRelayerPrices({ client, manifest });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.label)).toEqual(['v1']);
  });
});

const MODELED_GAS = [125_000n, 1_015_000n, 1_005_000n, 980_000n];
const SWEEP_GAS_DEPLOY_ALLOWANCE = 84_000n;
const ADD_PASSKEY = 'add_passkey';
const SWEEP_GAS_CEILINGS: Record<string, bigint> = {
  deposit: 270_000n,
  registration: 810_000n,
  [ADD_PASSKEY]: 740_000n,
};
const SWEEP_TIPS: Record<string, bigint> = { deposit: E18 / 5n, [ADD_PASSKEY]: 0n };
const KINDS = new Map<unknown, string>([
  [DEPOSIT_FACTORY, 'deposit'],
  [REGISTRATION_FACTORY, 'registration'],
  [ADD_PASSKEY_FACTORY, 'add_passkey'],
]);
const kindOf = (key: unknown) => KINDS.get(typeof key === 'string' ? key.toLowerCase() : key);
const sweepGasCeiling = (factory: unknown) => [true, SWEEP_GAS_CEILINGS[kindOf(factory)!]];
const BALANCES: Record<Address, bigint> = {
  [WITHDRAWAL_SUBSIDY]: 5n * E18,
  [DEPOSIT_SUBSIDY]: 10n * E18,
  [SUSDS_WITHDRAWAL_SUBSIDY]: 0n,
  [SUSDS_DEPOSIT_SUBSIDY]: 0n,
};
const SUBSIDY_TOKENS: Record<Address, Address> = {
  [SUSDS_WITHDRAWAL_SUBSIDY]: SUSDS,
  [SUSDS_DEPOSIT_SUBSIDY]: SUSDS,
};
const SYMBOLS: Record<Address, string> = { [TOKEN]: 'USDC', [SUSDS]: 'sUSDS' };

function fakeClient(
  updatedAt: bigint,
  executorAbi: typeof OperationExecutorAbi | typeof LegacyOperationExecutorAbi = OperationExecutorAbi,
  overrides: Record<string, (args: readonly unknown[], address: Address) => unknown> = {},
): PublicClient {
  const executorCode = `0x00${toFunctionSelector(getAbiItem({ abi: executorAbi, name: 'execute' })).slice(2)}00`;
  const reads: Record<string, (args: readonly unknown[], address: Address) => unknown> = {
    PRICE_FEED: () => FEED,
    TOKEN: (_, address) => SUBSIDY_TOKENS[address] ?? TOKEN,
    symbol: (_, address) => SYMBOLS[address],
    TOKEN_DECIMALS: () => 18,
    decimals: () => 8,
    latestRoundData: () => [1n, 3_000n * 10n ** 8n, 0n, updatedAt, 1n],
    balanceOf: ([holder]) => BALANCES[holder as Address],
    $flowPricing: ([flow]) => [flow === 0 ? GWEI : 0n, 2n * E18],
    modeledTxGas: ([flow]) => MODELED_GAS[flow as number],
    $depositConfig: () => [E18 / 20n, E18, E18 / 10n],
    SWEEP_GAS_DEPLOY_ALLOWANCE: () => SWEEP_GAS_DEPLOY_ALLOWANCE,
    $sweepGasCeilings: ([key]) => sweepGasCeiling(key),
    rowFor: ([token, key]) => {
      const tip = SWEEP_TIPS[kindOf(key) ?? ''];
      if (tip === undefined) {
        throw new ContractFunctionRevertedError({ abi: [], functionName: 'rowFor' });
      }
      return [token, token, 0n, tip];
    },
    ...overrides,
  };
  return {
    estimateMaxPriorityFeePerGas: () => Promise.resolve((4n * GWEI) / 100n),
    getBlock: () => Promise.resolve({ number: 100n, timestamp: NOW, baseFeePerGas: 10n * GWEI }),
    getCode: () => Promise.resolve(executorCode),
    readContract: (call: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      return new Promise(resolve => resolve(reads[call.functionName]!(call.args ?? [], call.address)));
    },
  } as unknown as PublicClient;
}
