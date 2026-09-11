import { describe, expect, test } from '@jest/globals';
import { type Address, type Hex, decodeFunctionData, multicall3Abi } from 'viem';

import { DepositSubsidyManagerAbi, SIPAAbi, SIPAFactoryAbi } from './artifacts.js';
import { encodeDepositIntentData } from './intent.js';
import {
  MULTICALL3_ADDRESS,
  buildSipaSweepOperation,
  encodeAggregate3,
  isContractDeployed,
} from './sipa_sweep_operation.js';

const SIPA = '0x1111111111111111111111111111111111111111' as Address;
const SIPA_FACTORY = '0x2222222222222222222222222222222222222222' as Address;
const SUBSIDY_MANAGER = '0x3333333333333333333333333333333333333333' as Address;
const EXECUTOR = '0x4444444444444444444444444444444444444444' as Address;
const TOKEN = '0x5555555555555555555555555555555555555555' as Address;
const IMPLEMENTATION = '0x6666666666666666666666666666666666666666' as Address;
const RECOVERY = '0x7777777777777777777777777777777777777777' as Address;
const INTENT_DATA = encodeDepositIntentData(`0x${'ab'.repeat(32)}`);
const INTENT_HASH = `0x${'cd'.repeat(32)}` as Hex;

const DEPLOY_ARGS = {
  implementation: IMPLEMENTATION,
  intentHash: INTENT_HASH,
  recoveryAddress: RECOVERY,
  rollupVersion: 4n,
  resweepable: true,
};
const SWEEP_ARGS = { token: TOKEN, relayer: EXECUTOR, intentData: INTENT_DATA, proofs: '0x' as Hex };

function decodeAggregate3(calldata: Hex) {
  const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data: calldata });
  expect(functionName).toBe('aggregate3');
  return args[0]!;
}

describe('buildSipaSweepOperation', () => {
  test('deploys and sweeps an undeployed SIPA through Multicall3', () => {
    const operation = buildSipaSweepOperation({
      deployed: false,
      sipa: SIPA,
      sipaFactory: SIPA_FACTORY,
      deployArgs: DEPLOY_ARGS,
      sweepArgs: SWEEP_ARGS,
      depositSubsidyManager: SUBSIDY_MANAGER,
      payoutToken: TOKEN,
    });
    expect(operation.target).toBe(MULTICALL3_ADDRESS);
    expect(operation.payoutToken).toBe(TOKEN);
    const [deploy, sweep] = decodeAggregate3(operation.calldata);
    expect(deploy.target).toBe(SIPA_FACTORY);
    // Anyone may deploy the SIPA before the operation runs; the collision must not strand the sweep.
    expect(deploy.allowFailure).toBe(true);
    expect(decodeFunctionData({ abi: SIPAFactoryAbi, data: deploy.callData })).toEqual({
      functionName: 'deploySIPA',
      args: [IMPLEMENTATION, INTENT_HASH, RECOVERY, 4n, true],
    });
    expect(sweep.target).toBe(SUBSIDY_MANAGER);
    expect(sweep.allowFailure).toBe(false);
    expect(decodeFunctionData({ abi: DepositSubsidyManagerAbi, data: sweep.callData })).toEqual({
      functionName: 'sweepForSubsidy',
      args: [SIPA, TOKEN, EXECUTOR, INTENT_DATA, '0x'],
    });
  });

  test('sweeps a deployed SIPA through the subsidy manager in one call', () => {
    const operation = buildSipaSweepOperation({
      deployed: true,
      sipa: SIPA,
      sipaFactory: SIPA_FACTORY,
      deployArgs: DEPLOY_ARGS,
      sweepArgs: SWEEP_ARGS,
      depositSubsidyManager: SUBSIDY_MANAGER,
      payoutToken: TOKEN,
    });
    expect(operation.target).toBe(SUBSIDY_MANAGER);
    expect(decodeFunctionData({ abi: DepositSubsidyManagerAbi, data: operation.calldata })).toEqual({
      functionName: 'sweepForSubsidy',
      args: [SIPA, TOKEN, EXECUTOR, INTENT_DATA, '0x'],
    });
  });

  test('sweeps the SIPA directly when no subsidy manager is configured', () => {
    const deployed = buildSipaSweepOperation({
      deployed: true,
      sipa: SIPA,
      sipaFactory: SIPA_FACTORY,
      deployArgs: DEPLOY_ARGS,
      sweepArgs: SWEEP_ARGS,
      payoutToken: TOKEN,
    });
    expect(deployed.target).toBe(SIPA);
    expect(decodeFunctionData({ abi: SIPAAbi, data: deployed.calldata })).toEqual({
      functionName: 'sweep',
      args: [TOKEN, EXECUTOR, INTENT_DATA, '0x'],
    });

    const undeployed = buildSipaSweepOperation({
      deployed: false,
      sipa: SIPA,
      sipaFactory: SIPA_FACTORY,
      deployArgs: DEPLOY_ARGS,
      sweepArgs: SWEEP_ARGS,
      payoutToken: TOKEN,
      multicall3: EXECUTOR,
    });
    expect(undeployed.target).toBe(EXECUTOR);
    const [, sweep] = decodeAggregate3(undeployed.calldata);
    expect(sweep.target).toBe(SIPA);
  });

  test('a deposit bundle stays far below the broadcast_sipa calldata capacity', () => {
    const operation = buildSipaSweepOperation({
      deployed: false,
      sipa: SIPA,
      sipaFactory: SIPA_FACTORY,
      deployArgs: DEPLOY_ARGS,
      sweepArgs: SWEEP_ARGS,
      depositSubsidyManager: SUBSIDY_MANAGER,
      payoutToken: TOKEN,
    });
    // The 2k tier holds 67 fields of 31 bytes.
    expect((operation.calldata.length - 2) / 2).toBeLessThan(67 * 31);
  });
});

describe('encodeAggregate3', () => {
  test('round-trips its calls', () => {
    const calls = [
      { target: SIPA, allowFailure: false, callData: '0x01' as Hex },
      { target: EXECUTOR, allowFailure: true, callData: '0x0203' as Hex },
    ];
    expect(decodeAggregate3(encodeAggregate3(calls))).toEqual(calls);
  });
});

describe('isContractDeployed', () => {
  test('reads code presence off the client', async () => {
    const client = (code: Hex | undefined) => ({ getCode: () => Promise.resolve(code) }) as any;
    expect(await isContractDeployed(client('0x6001'), SIPA)).toBe(true);
    expect(await isContractDeployed(client('0x'), SIPA)).toBe(false);
    expect(await isContractDeployed(client(undefined), SIPA)).toBe(false);
  });
});
