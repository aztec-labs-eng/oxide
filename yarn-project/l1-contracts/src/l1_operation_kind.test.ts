import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, test } from '@jest/globals';
import { type Address, type Hex, encodeFunctionData, getAddress } from 'viem';

import { encodeAcrossBridgeEscrowDeploy } from './across_bridge_on_withdraw.js';
import { OxidePortalAbi } from './artifacts.js';
import { CctpBridgeRoute, encodeCctpBridgeEscrowDeploy } from './cctp_bridge_on_withdraw.js';
import { encodeDepositIntentData } from './intent.js';
import { classifyL1Operation } from './l1_operation_kind.js';
import { SipaIntent } from './sipa_factory.js';
import { buildSipaDeployAndSweepOperation, buildSipaSweepOperation } from './sipa_sweep_operation.js';
import { SwapRoute, encodeLegacySwapEscrowDeploy, encodeSwapEscrowDeploy } from './swap_on_withdraw.js';

const ADDRESS = '0x1111111111111111111111111111111111111111' as Address;
const TOKEN = '0x5555555555555555555555555555555555555555' as Address;
const BYTES32 = `0x${'22'.repeat(32)}` as Hex;
const RECOVERY = `0x00${'77'.repeat(31)}` as Hex;
const BALANCE = L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(ADDRESS));

const SWEEP = {
  sipa: ADDRESS,
  sweepArgs: { token: TOKEN, relayer: ADDRESS, intentData: encodeDepositIntentData(BYTES32), proofs: '0x' as Hex },
  payoutToken: TOKEN,
  condition: BALANCE,
};
const DEPLOY_ARGS = {
  implementation: ADDRESS,
  intentHash: BYTES32,
  recoveryCommitment: RECOVERY,
  rollupVersion: 4n,
  resweepable: true,
  forwardingTable: getAddress(ADDRESS),
};
const DEPLOY_SWEEP = { ...SWEEP, sipaFactory: ADDRESS, deployArgs: DEPLOY_ARGS };
const EXECUTOR_CALL = { executor: ADDRESS, userPayload: '0x' as Hex, relayerPayload: '0x' as Hex, amount: 1n };

function operation(calldata: Hex, condition = L1OperationCondition.immediate()): BroadcastL1Operation {
  return {
    target: EthAddress.fromString(ADDRESS),
    payoutToken: EthAddress.fromString(TOKEN),
    calldata: Buffer.from(calldata.slice(2), 'hex'),
    condition,
  };
}

describe('classifyL1Operation', () => {
  test('classifies a MessageInOutbox operation as a withdrawal finalization', () => {
    expect(classifyL1Operation(operation('0xabcdef', L1OperationCondition.messageInOutbox()))).toBe(
      'withdrawal_finalization',
    );
  });

  test.each([
    ['refundFrozenNotes', { ...EXECUTOR_CALL, nullifiers: [BYTES32], proof: '0x', teeSignature: '0x' }],
    ['refundFrozenDeposit', { ...EXECUTOR_CALL, siloedNullifier: BYTES32, proof: '0x', teeSignature: '0x' }],
    [
      'refundUnprocessedDeposit',
      {
        ...EXECUTOR_CALL,
        siloedNullifier: BYTES32,
        messageHash: BYTES32,
        messageLeafIndex: 3n,
        proof: '0x',
        teeSignature: '0x',
      },
    ],
  ] as const)('classifies %s as a refund', (functionName, args) => {
    const calldata = encodeFunctionData({ abi: OxidePortalAbi, functionName, args: [args] } as never);
    expect(classifyL1Operation(operation(calldata))).toBe('refund');
  });

  test('classifies a subsidized UpdateMetadata deploy-and-sweep as a metadata sweep', () => {
    const op = buildSipaDeployAndSweepOperation({
      ...DEPLOY_SWEEP,
      intent: SipaIntent.UpdateMetadata,
      depositSubsidy: ADDRESS,
    });
    expect(classifyL1Operation(op)).toBe('metadata_sweep');
  });

  test.each([
    ['a subsidized deposit deploy-and-sweep', { intent: SipaIntent.Deposit, depositSubsidy: ADDRESS }],
    ['a Multicall3 UpdateMetadata deploy-and-sweep', { intent: SipaIntent.UpdateMetadata }],
  ])('classifies %s as a sweep', (_, params) => {
    expect(classifyL1Operation(buildSipaDeployAndSweepOperation({ ...DEPLOY_SWEEP, ...params }))).toBe('sweep');
  });

  test.each([
    ['a direct sweep', {}],
    ['a subsidized sweep', { depositSubsidy: ADDRESS }],
  ])('classifies %s of a deployed SIPA as a sweep', (_, params) => {
    expect(classifyL1Operation(buildSipaSweepOperation({ ...SWEEP, ...params }))).toBe('sweep');
  });

  test('classifies a swap escrow deploy as a swap', () => {
    const escrow = { route: SwapRoute.USDC, recipient: ADDRESS, recoveryCommitment: RECOVERY, relayerTip: 1n };
    expect(
      classifyL1Operation(
        operation(encodeSwapEscrowDeploy({ ...escrow, daiForGas: 0n, minEthForGas: 0n, nonce: BYTES32 }), BALANCE),
      ),
    ).toBe('swap');
    expect(classifyL1Operation(operation(encodeLegacySwapEscrowDeploy({ ...escrow, nonce: BYTES32 }), BALANCE))).toBe(
      'swap',
    );
  });

  test('classifies a bridge escrow deploy as a bridge', () => {
    const cctp = encodeCctpBridgeEscrowDeploy({
      route: CctpBridgeRoute.Direct,
      destinationDomain: 3,
      recipient: ADDRESS,
      minFinalityThreshold: 2000,
      maxFee: 0n,
      recoveryCommitment: RECOVERY,
      relayerTip: 1n,
      nonce: BYTES32,
    });
    const across = encodeAcrossBridgeEscrowDeploy({
      acrossInputToken: TOKEN,
      destinationChainId: 10n,
      recipient: ADDRESS,
      acrossOutputToken: TOKEN,
      acrossOutputTokenDecimals: 6,
      acrossFee: 0n,
      recoveryCommitment: RECOVERY,
      relayerTip: 1n,
      nonce: BYTES32,
    });
    expect(classifyL1Operation(operation(cctp, BALANCE))).toBe('bridge');
    expect(classifyL1Operation(operation(across, BALANCE))).toBe('bridge');
  });

  test('classifies unknown calldata as other', () => {
    expect(classifyL1Operation(operation('0x'))).toBe('other');
    expect(classifyL1Operation(operation('0xdeadbeef00', BALANCE))).toBe('other');
  });
});
